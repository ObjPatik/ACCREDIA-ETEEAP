import mimetypes
import os

from django.core import signing
from django.core.exceptions import ValidationError
from django.core.files.storage import default_storage
from django.http import FileResponse
from django.urls import reverse
from rest_framework.decorators import api_view, permission_classes
from rest_framework.permissions import AllowAny, IsAuthenticated
from rest_framework.response import Response

from .models import ApplicantDocument, User


SIGNED_URL_SALT = 'accredia.document-signed-url'
SIGNED_URL_MAX_AGE_SECONDS = 300


def _can_view(user, doc):
    if user.role == 'applicant':
        return doc.application.applicant_id == user.id
    if user.role == 'evaluator':
        return doc.application.status != 'draft'
    if user.role == 'admin':
        return True
    return False


@api_view(['GET'])
@permission_classes([IsAuthenticated])
def create_signed_document_url(request, document_id):
    doc = ApplicantDocument.objects.select_related('application').filter(id=document_id).first()
    if doc is None:
        return Response({'detail': 'Not found.'}, status=404)
    if not _can_view(request.user, doc):
        return Response({'detail': 'Not authorized'}, status=403)

    token = signing.dumps(
        {'doc': str(doc.id), 'user': str(request.user.id)},
        salt=SIGNED_URL_SALT,
    )
    url = request.build_absolute_uri(reverse('signed-document', args=[token]))
    return Response({
        'url': url,
        'expires_in_seconds': SIGNED_URL_MAX_AGE_SECONDS,
    })


@api_view(['GET'])
@permission_classes([AllowAny])
def open_signed_document(request, token):
    try:
        payload = signing.loads(
            token,
            salt=SIGNED_URL_SALT,
            max_age=SIGNED_URL_MAX_AGE_SECONDS,
        )
    except signing.SignatureExpired:
        return Response({'detail': 'This link has expired.'}, status=403)
    except signing.BadSignature:
        return Response({'detail': 'Invalid link.'}, status=403)

    try:
        user = User.objects.filter(id=payload.get('user')).first()
        doc = ApplicantDocument.objects.select_related('application').filter(
            id=payload.get('doc')
        ).first()
    except (ValidationError, ValueError, TypeError):
        user = None
        doc = None

    if user is None or doc is None or not user.is_active or not _can_view(user, doc):
        return Response({'detail': 'Not authorized'}, status=403)

    if not default_storage.exists(doc.file_path):
        return Response({'detail': 'Not found.'}, status=404)

    content_type = (
        doc.mime_type
        or mimetypes.guess_type(doc.file_name)[0]
        or 'application/octet-stream'
    )
    safe_filename = os.path.basename(doc.file_name)
    safe_filename = safe_filename.replace('"', '').replace("'", '').replace('\r', '').replace('\n', '')

    response = FileResponse(
        default_storage.open(doc.file_path, 'rb'),
        content_type=content_type,
    )
    response['Content-Disposition'] = f'inline; filename="{safe_filename}"'
    return response
