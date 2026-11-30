from datetime import date
from decimal import Decimal, InvalidOperation, ROUND_HALF_UP

from django.conf import settings
from django.utils import timezone


CRITERIA = ('issuer_tier', 'contact_hours', 'assessment_rigor', 'recency')
SCORE_QUANTUM = Decimal('0.01')
YEAR_DAYS = Decimal('365.2425')


class RubricConfigurationError(ValueError):
    pass


def _decimal(value, label):
    try:
        result = Decimal(str(value))
    except (InvalidOperation, TypeError, ValueError):
        raise RubricConfigurationError(f'{label} must be a number.')
    if not result.is_finite():
        raise RubricConfigurationError(f'{label} must be finite.')
    return result


def _validate_score_map(score_map, expected_keys, name):
    if not isinstance(score_map, dict) or set(score_map) != set(expected_keys):
        raise RubricConfigurationError(
            f'{name} must define scores for: {", ".join(sorted(expected_keys))}.'
        )
    validated = {}
    for key, raw_score in score_map.items():
        score = _decimal(raw_score, f'{name}.{key}')
        if score < 0 or score > 100:
            raise RubricConfigurationError(f'{name}.{key} must be between 0 and 100.')
        validated[key] = score
    return validated


def _load_rubric(rubric):
    rubric = rubric if rubric is not None else getattr(settings, 'CERTIFICATE_VALUATION_RUBRIC', {})
    if not isinstance(rubric, dict):
        raise RubricConfigurationError('The certificate valuation rubric must be an object.')

    version = rubric.get('version')
    if not isinstance(version, str) or not version.strip():
        raise RubricConfigurationError('The certificate valuation rubric must have a version.')

    weights = rubric.get('weights')
    if not isinstance(weights, dict) or set(weights) != set(CRITERIA):
        raise RubricConfigurationError(
            f'Rubric weights must define exactly: {", ".join(CRITERIA)}.'
        )
    validated_weights = {
        key: _decimal(value, f'weights.{key}') for key, value in weights.items()
    }
    if any(value < 0 for value in validated_weights.values()):
        raise RubricConfigurationError('Rubric weights cannot be negative.')
    if sum(validated_weights.values()) != Decimal('100'):
        raise RubricConfigurationError('Rubric weights must sum to 100.')

    benchmark = _decimal(rubric.get('contact_hours_benchmark'), 'contact_hours_benchmark')
    if benchmark <= 0:
        raise RubricConfigurationError('contact_hours_benchmark must be greater than zero.')

    issuer_scores = _validate_score_map(
        rubric.get('issuer_tier_scores'),
        ('government_accredited', 'recognized_hei', 'professional_body', 'other_verified'),
        'issuer_tier_scores',
    )
    rigor_scores = _validate_score_map(
        rubric.get('assessment_rigor_scores'),
        ('none', 'attendance', 'quiz', 'written_exam', 'practical', 'exam_and_practical'),
        'assessment_rigor_scores',
    )

    raw_bands = rubric.get('recency_bands')
    if not isinstance(raw_bands, list) or not raw_bands:
        raise RubricConfigurationError('recency_bands must be a non-empty list.')
    bands = []
    previous_max = Decimal('-1')
    for index, band in enumerate(raw_bands):
        if not isinstance(band, dict) or 'score' not in band or 'max_age_years' not in band:
            raise RubricConfigurationError('Each recency band needs max_age_years and score.')
        score = _decimal(band['score'], f'recency_bands[{index}].score')
        if score < 0 or score > 100:
            raise RubricConfigurationError('Recency scores must be between 0 and 100.')
        max_age = band['max_age_years']
        if max_age is None:
            if index != len(raw_bands) - 1:
                raise RubricConfigurationError('The open-ended recency band must be last.')
        else:
            max_age = _decimal(max_age, f'recency_bands[{index}].max_age_years')
            if max_age < 0 or max_age <= previous_max:
                raise RubricConfigurationError('Recency band limits must increase.')
            previous_max = max_age
        bands.append({'max_age_years': max_age, 'score': score})
    if bands[-1]['max_age_years'] is not None:
        raise RubricConfigurationError('The final recency band must be open-ended.')

    return {
        'version': version.strip(),
        'weights': validated_weights,
        'contact_hours_benchmark': benchmark,
        'issuer_tier_scores': issuer_scores,
        'assessment_rigor_scores': rigor_scores,
        'recency_bands': bands,
    }


def _rounded(value):
    return value.quantize(SCORE_QUANTUM, rounding=ROUND_HALF_UP)


def _json_number(value):
    return float(_rounded(value))


def calculate_certificate_value(metadata, rubric=None, today=None):
    """Return a normalized, auditable certificate score and rubric snapshot."""
    rubric = _load_rubric(rubric)
    issuer_tier = metadata['issuer_tier']
    assessment_rigor = metadata['assessment_rigor']
    issue_date = metadata['issue_date']
    contact_hours = _decimal(metadata['contact_hours'], 'contact_hours')

    if issuer_tier not in rubric['issuer_tier_scores']:
        raise ValueError('The selected issuer tier is not configured in the rubric.')
    if assessment_rigor not in rubric['assessment_rigor_scores']:
        raise ValueError('The selected assessment rigor is not configured in the rubric.')
    if contact_hours < 0:
        raise ValueError('Contact hours cannot be negative.')
    if not isinstance(issue_date, date):
        raise ValueError('Issue date must be a date.')

    today = today or timezone.localdate()
    age_days = (today - issue_date).days
    if age_days < 0:
        raise ValueError('Issue date cannot be in the future.')
    age_years = Decimal(age_days) / YEAR_DAYS

    recency_score = None
    for band in rubric['recency_bands']:
        if band['max_age_years'] is None or age_years <= band['max_age_years']:
            recency_score = band['score']
            break
    if recency_score is None:
        raise RubricConfigurationError('No recency band applies to the certificate.')

    criterion_scores = {
        'issuer_tier': rubric['issuer_tier_scores'][issuer_tier],
        'contact_hours': min(
            contact_hours / rubric['contact_hours_benchmark'] * Decimal('100'),
            Decimal('100'),
        ),
        'assessment_rigor': rubric['assessment_rigor_scores'][assessment_rigor],
        'recency': recency_score,
    }
    criterion_values = {
        'issuer_tier': issuer_tier,
        'contact_hours': _json_number(contact_hours),
        'assessment_rigor': assessment_rigor,
        'recency': issue_date.isoformat(),
    }

    breakdown = {}
    weighted_total = Decimal('0')
    for criterion in CRITERIA:
        score = criterion_scores[criterion]
        weight = rubric['weights'][criterion]
        weighted_points = score * weight / Decimal('100')
        weighted_total += weighted_points
        breakdown[criterion] = {
            'value': criterion_values[criterion],
            'score': _json_number(score),
            'weight': _json_number(weight),
            'weighted_points': _json_number(weighted_points),
        }
    breakdown['contact_hours']['benchmark_hours'] = _json_number(
        rubric['contact_hours_benchmark']
    )
    breakdown['recency']['age_years'] = _json_number(age_years)

    snapshot = {
        'version': rubric['version'],
        'weights': {key: _json_number(value) for key, value in rubric['weights'].items()},
        'contact_hours_benchmark': _json_number(rubric['contact_hours_benchmark']),
        'issuer_tier_scores': {
            key: _json_number(value) for key, value in rubric['issuer_tier_scores'].items()
        },
        'assessment_rigor_scores': {
            key: _json_number(value) for key, value in rubric['assessment_rigor_scores'].items()
        },
        'recency_bands': [
            {
                'max_age_years': (
                    _json_number(band['max_age_years'])
                    if band['max_age_years'] is not None else None
                ),
                'score': _json_number(band['score']),
            }
            for band in rubric['recency_bands']
        ],
    }
    return {
        'total_score': _rounded(weighted_total),
        'criterion_breakdown': breakdown,
        'rubric_snapshot': snapshot,
        'rubric_version': rubric['version'],
    }
