import unicodedata

from .models import AccreditedIssuer


def _normalize_issuer_name(value):
    normalized = unicodedata.normalize('NFKC', str(value or '')).casefold()
    return ''.join(character for character in normalized if character.isalnum())


def verify_certificate_metadata(metadata):
    """Verify issuer and serial metadata against the locally maintained whitelist."""
    metadata = metadata if isinstance(metadata, dict) else {}
    issuer_name = str(metadata.get('issuer') or '').strip()
    serial_id = str(metadata.get('serial_id') or '').strip()

    match = None
    normalized_issuer = _normalize_issuer_name(issuer_name)
    if normalized_issuer:
        for issuer in AccreditedIssuer.objects.filter(is_active=True):
            candidates = [issuer.issuer_name]
            if isinstance(issuer.aliases, list):
                candidates.extend(issuer.aliases)
            if any(_normalize_issuer_name(candidate) == normalized_issuer for candidate in candidates):
                match = issuer
                break

    issuer_accredited = bool(match) if issuer_name else None
    missing_fields = []
    if not issuer_name:
        missing_fields.append('issuer name')
    if not serial_id:
        missing_fields.append('serial ID')

    if missing_fields:
        status = 'incomplete'
        message = f"Missing {' and '.join(missing_fields)}."
        if issuer_name and not match:
            message += ' Issuer is not listed in the accredited issuer registry.'
    elif not match:
        status = 'unaccredited'
        message = 'Issuer is not listed in the accredited issuer registry.'
    else:
        status = 'verified'
        message = 'Issuer is accredited and a serial ID is present.'

    return {
        'status': status,
        'issuer_accredited': issuer_accredited,
        'verified_issuer': match.issuer_name if match else '',
        'message': message,
    }