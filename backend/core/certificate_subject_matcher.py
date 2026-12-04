from functools import lru_cache
import math

try:
    import numpy as np
except ImportError:
    np = None
from django.conf import settings


class CertificateMatcherUnavailable(RuntimeError):
    pass


class CertificateMatcherConfigurationError(ValueError):
    pass


LABELS = {
    'full_credit': 'Full Credit',
    'partial_credit': 'Partial Credit',
    'portfolio_support': 'Portfolio Support',
    'review_only': 'Below threshold - review only',
}


@lru_cache(maxsize=2)
def _load_model(model_name):
    try:
        from sentence_transformers import SentenceTransformer
    except ImportError as exc:
        raise CertificateMatcherUnavailable(
            'sentence-transformers is not installed in the backend environment.'
        ) from exc

    try:
        return SentenceTransformer(model_name)
    except Exception as exc:
        raise CertificateMatcherUnavailable(
            f'The Sentence-BERT model "{model_name}" could not be loaded.'
        ) from exc


@lru_cache(maxsize=32)
def _encode_curriculum(model_name, course_corpus):
    if np is None:
        raise CertificateMatcherUnavailable(
            'numpy is not installed in the backend environment.'
        )

    model = _load_model(model_name)
    try:
        encoded = model.encode(
            [course_text for _, course_text in course_corpus],
            convert_to_numpy=True,
            normalize_embeddings=True,
            show_progress_bar=False,
        )
    except Exception as exc:
        raise CertificateMatcherUnavailable(
            'Unable to embed the BSIT curriculum with the configured Sentence-BERT model.'
        ) from exc
    return np.asarray(encoded, dtype=np.float32)


def _matching_configuration(configuration):
    if not isinstance(configuration, dict):
        raise CertificateMatcherConfigurationError(
            'Certificate subject matching configuration must be an object.'
        )
    model_name = configuration.get('model')
    if not isinstance(model_name, str) or not model_name.strip():
        raise CertificateMatcherConfigurationError(
            'A Sentence-BERT model name is required.'
        )
    try:
        thresholds = {
            key: float(configuration[key])
            for key in (
                'full_credit_threshold',
                'partial_credit_threshold',
                'portfolio_support_threshold',
            )
        }
        top_k = int(configuration['top_k'])
    except (KeyError, TypeError, ValueError) as exc:
        raise CertificateMatcherConfigurationError(
            'Matching thresholds and top_k must be configured.'
        ) from exc
    if not all(math.isfinite(value) and 0 <= value <= 1 for value in thresholds.values()):
        raise CertificateMatcherConfigurationError(
            'Similarity thresholds must be finite values between 0 and 1.'
        )
    if not (
        thresholds['full_credit_threshold']
        > thresholds['partial_credit_threshold']
        > thresholds['portfolio_support_threshold']
    ):
        raise CertificateMatcherConfigurationError(
            'Thresholds must descend from full credit to portfolio support.'
        )
    if top_k < 1:
        raise CertificateMatcherConfigurationError('top_k must be positive.')
    return model_name.strip(), thresholds, top_k


def _course_text(course):
    code = str(course.get('code') or '').strip()
    title = str(course.get('title') or '').strip()
    description = str(course.get('description') or '').strip()
    return f'Course code: {code}\nCourse title: {title}\nSyllabus description: {description}'


def rank_certificate_subjects(
    competency_descriptors,
    curriculum_subjects,
    configuration=None,
    top_k=None,
):
    """Rank curriculum subjects by normalized Sentence-BERT cosine similarity."""
    configuration = configuration or getattr(settings, 'CERTIFICATE_SUBJECT_MATCHING', {})
    model_name, thresholds, configured_top_k = _matching_configuration(configuration)
    top_k = configured_top_k if top_k is None else top_k
    if not isinstance(top_k, int) or top_k < 1:
        raise ValueError('top_k must be a positive integer.')

    descriptors = str(competency_descriptors or '').strip()
    if len(descriptors) < 12:
        raise ValueError('Certificate competency descriptors are required for matching.')
    if not curriculum_subjects:
        return []

    course_corpus = tuple(
        (str(course.get('id') or ''), _course_text(course))
        for course in curriculum_subjects
    )
    if any(
        not course_id
        or not str(course.get('code') or '').strip()
        or not str(course.get('title') or '').strip()
        for (course_id, _), course in zip(course_corpus, curriculum_subjects)
    ):
        raise ValueError('Each curriculum subject needs an id, code, and title.')

    if np is None:
        raise CertificateMatcherUnavailable(
            'numpy is not installed in the backend environment.'
        )

    model = _load_model(model_name)
    try:
        query_embeddings = np.asarray(
            model.encode(
                [f'Certificate competencies and learning outcomes:\n{descriptors}'],
                convert_to_numpy=True,
                normalize_embeddings=True,
                show_progress_bar=False,
            ),
            dtype=np.float32,
        )
    except Exception as exc:
        raise CertificateMatcherUnavailable(
            'Unable to embed the certificate competencies with Sentence-BERT.'
        ) from exc
    course_embeddings = _encode_curriculum(model_name, course_corpus)

    if (
        query_embeddings.ndim != 2
        or query_embeddings.shape[0] != 1
        or course_embeddings.ndim != 2
        or course_embeddings.shape[0] != len(curriculum_subjects)
        or query_embeddings.shape[1] != course_embeddings.shape[1]
        or not np.isfinite(query_embeddings).all()
        or not np.isfinite(course_embeddings).all()
    ):
        raise CertificateMatcherUnavailable(
            'Sentence-BERT returned invalid embedding dimensions or values.'
        )

    similarity_scores = np.clip(
        course_embeddings @ query_embeddings[0],
        -1.0,
        1.0,
    )
    ranked = []
    for course, similarity in zip(curriculum_subjects, similarity_scores):
        cosine_similarity = float(similarity)
        if cosine_similarity >= thresholds['full_credit_threshold']:
            recommendation_class = 'full_credit'
        elif cosine_similarity >= thresholds['partial_credit_threshold']:
            recommendation_class = 'partial_credit'
        elif cosine_similarity >= thresholds['portfolio_support_threshold']:
            recommendation_class = 'portfolio_support'
        else:
            recommendation_class = 'review_only'

        ranked.append({
            'curriculum_subject_id': str(course['id']),
            'curriculum_code': course['code'],
            'curriculum_title': course['title'],
            'cosine_similarity': round(cosine_similarity, 4),
            'confidence': round(max(0.0, cosine_similarity) * 100, 1),
            'recommendation_class': recommendation_class,
            'recommendation_label': LABELS[recommendation_class],
            'below_threshold': recommendation_class == 'review_only',
        })

    ranked.sort(
        key=lambda item: (-item['cosine_similarity'], item['curriculum_code'])
    )
    for rank, match in enumerate(ranked[:top_k], start=1):
        match['rank'] = rank
    return ranked[:top_k]
