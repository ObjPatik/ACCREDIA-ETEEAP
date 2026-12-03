import base64
import json
from io import BytesIO
from unittest.mock import AsyncMock, patch

from asgiref.sync import async_to_sync
from django.core.files.storage import default_storage
from django.test import TestCase
from PIL import Image
from rest_framework.test import APIRequestFactory, force_authenticate

from .gemini_service import gemini_service
from .certificate_verification import verify_certificate_metadata
from .models import AccreditedIssuer, ApplicantDocument, Application, Program, User
from .upload_views import process_certificate_ocr_sync, upload_document
from .views import ApplicantDocumentViewSet

# Create your tests here.


class DocumentUploadTests(TestCase):
    def setUp(self):
        self.user = User.objects.create_user(
            email='upload-test@example.com',
            password='TestPass123!',
            full_name='Upload Test',
        )
        self.program = Program.objects.create(
            code='TEST',
            name='Test Program',
        )
        self.application = Application.objects.create(
            applicant=self.user,
            program=self.program,
            status='draft',
        )
        self.factory = APIRequestFactory()

    def tearDown(self):
        for document in ApplicantDocument.objects.filter(application=self.application):
            if default_storage.exists(document.file_path):
                default_storage.delete(document.file_path)

    def upload(self, file_name='document.txt', content=b'test document', document_type='other'):
        request = self.factory.post(
            '/api/upload/document/',
            {
                'application_id': str(self.application.id),
                'document_type': document_type,
                'file_name': file_name,
                'file_data': base64.b64encode(content).decode('ascii'),
                'mime_type': 'text/plain',
            },
            format='json',
        )
        force_authenticate(request, user=self.user)
        return upload_document(request)

    def test_upload_records_sha256_and_file_availability(self):
        response = self.upload()

        self.assertEqual(response.status_code, 201)
        self.assertEqual(response.data['file_available'], True)
        self.assertEqual(len(response.data['file_sha256']), 64)

    def test_duplicate_upload_returns_conflict_without_new_record(self):
        first = self.upload()
        second = self.upload()

        self.assertEqual(first.status_code, 201)
        self.assertEqual(second.status_code, 409)
        self.assertEqual(second.data['code'], 'duplicate_document')
        self.assertEqual(ApplicantDocument.objects.filter(application=self.application).count(), 1)

    @patch('core.upload_views.OCR_EXECUTOR.submit')
    def test_tor_upload_returns_before_ocr_and_preserves_original_file(self, submit):
        response = self.upload(
            file_name='tor.pdf',
            content=b'%PDF-original-tor',
            document_type='tor',
        )

        self.assertEqual(response.status_code, 201)
        document = ApplicantDocument.objects.get(id=response.data['id'])
        self.assertEqual(document.ocr_status, 'pending')
        self.assertEqual(document.ocr_error, '')
        self.assertTrue(default_storage.exists(document.file_path))
        submit.assert_called_once()

    @patch('core.upload_views.OCR_EXECUTOR.submit')
    def test_certificate_upload_queues_ocr_and_returns_pending(self, submit):
        response = self.upload(
            file_name='certificate.pdf',
            content=b'%PDF-certificate',
            document_type='certificate',
        )

        self.assertEqual(response.status_code, 201)
        document = ApplicantDocument.objects.get(id=response.data['id'])
        self.assertEqual(document.ocr_status, 'pending')
        self.assertEqual(document.certificate_metadata, {})
        submit.assert_called_once()

    @patch('core.upload_views.gemini_service.extract_certificate_metadata', new_callable=AsyncMock)
    def test_certificate_ocr_persists_structured_metadata(self, extract_metadata):
        metadata = {
            'recipient_name': 'Alex Example',
            'title': 'First Aid Training',
            'issuer': 'Example Institute',
            'contact_hours': '8 hours',
            'issue_date': '2026-03-14',
            'serial_id': 'CERT-2026-01',
            'competencies': ['CPR', 'Emergency response'],
        }
        extract_metadata.return_value = metadata
        document = ApplicantDocument.objects.create(
            application=self.application,
            document_type='certificate',
            file_name='certificate.pdf',
            file_path='docs/certificate.pdf',
            ocr_status='pending',
        )

        process_certificate_ocr_sync(document.id, 'encoded-document')

        document.refresh_from_db()
        self.assertEqual(document.ocr_status, 'completed')
        self.assertEqual(document.certificate_metadata, metadata)
        self.assertEqual(document.extracted_text, json.dumps(metadata, ensure_ascii=False))
        self.assertEqual(document.certificate_verification_status, 'unaccredited')
        self.assertFalse(document.certificate_issuer_accredited)

    def test_certificate_verification_matches_registered_alias(self):
        issuer = AccreditedIssuer.objects.create(
            issuer_name='Cebu Technical Institute',
            aliases=['CTI Training Center'],
        )

        result = verify_certificate_metadata({
            'issuer': 'cti training-center',
            'serial_id': 'CTI-2026-001',
        })

        self.assertEqual(result['status'], 'verified')
        self.assertTrue(result['issuer_accredited'])
        self.assertEqual(result['verified_issuer'], issuer.issuer_name)

    def test_certificate_verification_is_incomplete_when_serial_id_is_missing(self):
        AccreditedIssuer.objects.create(issuer_name='Cebu Technical Institute')

        result = verify_certificate_metadata({
            'issuer': 'Cebu Technical Institute',
            'serial_id': '',
        })

        self.assertEqual(result['status'], 'incomplete')
        self.assertTrue(result['issuer_accredited'])
        self.assertIn('serial ID', result['message'])

    @patch('core.upload_views.gemini_service.extract_certificate_metadata', new_callable=AsyncMock)
    def test_certificate_below_150_dpi_is_flagged_before_extraction(self, extract_metadata):
        image_buffer = BytesIO()
        Image.new('RGB', (800, 600), color='white').save(image_buffer, format='PNG', dpi=(100, 100))
        document = ApplicantDocument.objects.create(
            application=self.application,
            document_type='certificate',
            file_name='low-resolution-certificate.png',
            file_path='docs/low-resolution-certificate.png',
            ocr_status='pending',
        )

        process_certificate_ocr_sync(
            document.id,
            base64.b64encode(image_buffer.getvalue()).decode('ascii'),
        )

        document.refresh_from_db()
        self.assertEqual(document.ocr_status, 'failed')
        self.assertLess(document.scan_dpi, 150)
        self.assertIn('re-upload', document.legibility_warning.lower())
        extract_metadata.assert_not_awaited()

    def test_certificate_status_endpoint_returns_current_status_and_warning(self):
        document = ApplicantDocument.objects.create(
            application=self.application,
            document_type='certificate',
            file_name='certificate.pdf',
            file_path='docs/certificate.pdf',
            ocr_status='failed',
            scan_dpi=120,
            legibility_warning='Please re-upload at 150 DPI or higher.',
        )
        request = self.factory.get(f'/api/documents/{document.id}/status/')
        force_authenticate(request, user=self.user)

        response = ApplicantDocumentViewSet.as_view({'get': 'status'})(
            request,
            pk=str(document.id),
        )

        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.data['ocr_status'], 'failed')
        self.assertEqual(response.data['scan_dpi'], 120)
        self.assertIn('re-upload', response.data['legibility_warning'].lower())

    @patch('core.gemini_service._extract_local_text', return_value=(
        'Certificate of Completion: Workplace Safety\n'
        'This is to certify that Alex Example\n'
        'Issued by: Example Institute\n'
        'Contact Hours: 8 hours\n'
        'Date Issued: March 14, 2026\n'
        'Serial No: CERT-2026-01\n'
        'Competencies: Risk assessment; Emergency response'
    ))
    @patch.object(gemini_service, '_generate', new_callable=AsyncMock, return_value=None)
    def test_certificate_extraction_uses_local_parser_when_gemini_fails(self, _generate, _extract_text):
        metadata = async_to_sync(gemini_service.extract_certificate_metadata)(
            base64.b64encode(b'certificate-image').decode('ascii')
        )

        self.assertEqual(metadata['recipient_name'], 'Alex Example')
        self.assertEqual(metadata['title'], 'Workplace Safety')
        self.assertEqual(metadata['issuer'], 'Example Institute')
        self.assertEqual(metadata['contact_hours'], '8 hours')
        self.assertEqual(metadata['issue_date'], 'March 14, 2026')
        self.assertEqual(metadata['serial_id'], 'CERT-2026-01')
        self.assertEqual(metadata['competencies'], ['Risk assessment', 'Emergency response'])

    @patch('core.upload_views.EVALUATION_EXECUTOR.submit')
    def test_evaluation_returns_accepted_and_runs_in_background(self, submit):
        from .upload_views import process_application

        request = self.factory.post(
            '/api/application/process/',
            {'application_id': str(self.application.id)},
            format='json',
        )
        self.application.status = 'submitted'
        self.application.save(update_fields=['status'])
        self.user.role = 'evaluator'
        self.user.save(update_fields=['role'])
        force_authenticate(request, user=self.user)

        response = process_application(request)

        self.assertEqual(response.status_code, 202)
        self.application.refresh_from_db()
        self.assertEqual(self.application.status, 'processing')
        submit.assert_called_once()
