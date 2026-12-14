import base64
import json
import os
from datetime import date
from decimal import Decimal
from io import BytesIO
from types import SimpleNamespace
import unittest
from unittest.mock import AsyncMock, Mock, patch

from asgiref.sync import async_to_sync
from django.core.files.storage import default_storage
from django.db import IntegrityError, transaction
from django.test import SimpleTestCase, TestCase, override_settings
from django.utils import timezone
from PIL import Image
from rest_framework.test import APIRequestFactory, force_authenticate

from .gemini_service import GEMINI_FALLBACK_MODELS, _detect_document_mime_type, gemini_service
from .certificate_verification import verify_certificate_metadata
from .certificate_valuation import (
    RubricConfigurationError,
    calculate_certificate_value,
)
from .certificate_subject_matcher import (
    CertificateMatcherUnavailable,
    rank_certificate_subjects,
)
try:
    import numpy as np
except ModuleNotFoundError:
    np = None
from .models import (
    AccreditedIssuer,
    ApplicantDocument,
    Application,
    CertificateValuation,
    CurriculumSubject,
    Program,
    SubjectMatch,
    TORSubject,
    User,
    WorkExperience,
)
from .upload_views import (
    CERTIFICATE_MAX_FILE_SIZE,
    process_certificate_extraction_sync,
    process_certificate_ocr_sync,
    upload_document,
)
from .views import ApplicantDocumentViewSet, SubjectMatchViewSet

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
        if getattr(self.application, 'pk', None):
            for document in ApplicantDocument.objects.filter(application_id=self.application.pk):
                if default_storage.exists(document.file_path):
                    default_storage.delete(document.file_path)
        for path in getattr(self, '_uploaded_paths', []):
            if default_storage.exists(path):
                default_storage.delete(path)

    def upload(
        self,
        file_name='document.txt',
        content=b'test document',
        document_type='other',
        mime_type='text/plain',
    ):
        request = self.factory.post(
            '/api/upload/document/',
            {
                'application_id': str(self.application.id),
                'document_type': document_type,
                'file_name': file_name,
                'file_data': base64.b64encode(content).decode('ascii'),
                'mime_type': mime_type,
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
    def test_certificate_upload_queues_extraction_after_saving(self, submit):
        response = self.upload(
            file_name='certificate.pdf',
            content=b'%PDF-1.7\ncertificate',
            document_type='certificate',
            mime_type='application/pdf',
        )

        self.assertEqual(response.status_code, 201)
        document = ApplicantDocument.objects.get(id=response.data['id'])
        self.assertEqual(document.ocr_status, 'pending')
        self.assertTrue(default_storage.exists(document.file_path))
        submit.assert_called_once()

    def test_certificate_upload_rejects_unsupported_or_mismatched_file_types(self):
        unsupported = self.upload(
            file_name='certificate.gif',
            content=b'GIF89a',
            document_type='certificate',
            mime_type='image/gif',
        )
        mismatched = self.upload(
            file_name='certificate.pdf',
            content=b'%PDF-1.7\ncertificate',
            document_type='certificate',
            mime_type='image/png',
        )

        self.assertEqual(unsupported.status_code, 400)
        self.assertEqual(unsupported.data['code'], 'invalid_file_type')
        self.assertEqual(mismatched.status_code, 400)
        self.assertEqual(mismatched.data['code'], 'invalid_file_type')

    @patch('core.upload_views.OCR_EXECUTOR.submit')
    def test_certificate_upload_accepts_jpeg_and_png(self, submit):
        for extension, image_format, mime_type in (
            ('jpg', 'JPEG', 'image/jpeg'),
            ('png', 'PNG', 'image/png'),
        ):
            image_buffer = BytesIO()
            Image.new('RGB', (32, 32), color='white').save(image_buffer, format=image_format)
            response = self.upload(
                file_name=f'certificate.{extension}',
                content=image_buffer.getvalue(),
                document_type='certificate',
                mime_type=mime_type,
            )

            self.assertEqual(response.status_code, 201)

        self.assertEqual(submit.call_count, 2)

    @patch('core.upload_views.OCR_EXECUTOR.submit')
    def test_certificate_upload_uses_sha256_for_duplicate_detection(self, submit):
        first = self.upload(
            file_name='certificate.pdf',
            content=b'%PDF-1.7\nfirst',
            document_type='certificate',
            mime_type='application/pdf',
        )
        second = self.upload(
            file_name='certificate.pdf',
            content=b'%PDF-1.7\nother',
            document_type='certificate',
            mime_type='application/pdf',
        )
        duplicate = self.upload(
            file_name='different-name.pdf',
            content=b'%PDF-1.7\nfirst',
            document_type='certificate',
            mime_type='application/pdf',
        )

        self.assertEqual(first.status_code, 201)
        self.assertEqual(second.status_code, 201)
        self.assertEqual(duplicate.status_code, 409)
        self.assertEqual(duplicate.data['code'], 'duplicate_document')
        self.assertEqual(
            ApplicantDocument.objects.filter(
                application=self.application,
                document_type='certificate',
            ).count(),
            2,
        )
        self.assertEqual(submit.call_count, 2)

    @patch('core.upload_views.OCR_EXECUTOR.submit')
    def test_certificate_upload_enforces_ten_mib_limit_inclusive(self, submit):
        exact_limit_content = b'%PDF-' + b'a' * (CERTIFICATE_MAX_FILE_SIZE - 5)
        accepted = self.upload(
            file_name='limit.pdf',
            content=exact_limit_content,
            document_type='certificate',
            mime_type='application/pdf',
        )
        too_large = self.upload(
            file_name='too-large.pdf',
            content=b'%PDF-' + b'a' * (CERTIFICATE_MAX_FILE_SIZE - 4),
            document_type='certificate',
            mime_type='application/pdf',
        )

        self.assertEqual(accepted.status_code, 201)
        self.assertEqual(too_large.status_code, 413)
        self.assertEqual(too_large.data['code'], 'file_too_large')
        self.assertEqual(submit.call_count, 1)

    @patch('core.upload_views.OCR_EXECUTOR.submit', side_effect=RuntimeError('executor stopped'))
    def test_certificate_upload_reports_when_background_queue_is_unavailable(self, submit):
        response = self.upload(
            file_name='certificate.pdf',
            content=b'%PDF-1.7\ncertificate',
            document_type='certificate',
            mime_type='application/pdf',
        )

        self.assertEqual(response.status_code, 503)
        self.assertEqual(response.data['code'], 'certificate_processing_queue_failed')
        self.assertEqual(response.data['document']['ocr_status'], 'failed')
        self.assertTrue(default_storage.exists(response.data['document']['file_path']))
        submit.assert_called_once()

    @patch('core.upload_views.gemini_service.extract_certificate_metadata', new_callable=AsyncMock)
    def test_certificate_ocr_persists_structured_metadata(self, extract_metadata):
        metadata = {
            'recipient_name': 'Alex Example',
            'title': 'First Aid\x00 Training',
            'issuer': 'Example Institute',
            'contact_hours': '8 hours',
            'issue_date': '2026-03-14',
            'serial_id': 'CERT-2026-01',
            'competencies': ['CPR', 'Emergency\x00 response'],
        }
        extract_metadata.return_value = metadata
        document = ApplicantDocument.objects.create(
            application=self.application,
            document_type='certificate',
            file_name='certificate.pdf',
            file_path='docs/certificate.pdf',
            ocr_status='pending',
        )

        process_certificate_ocr_sync(
            document.id,
            base64.b64encode(b'encoded-document').decode('ascii'),
        )

        document.refresh_from_db()
        expected_metadata = {
            **metadata,
            'title': 'First Aid Training',
            'competencies': ['CPR', 'Emergency response'],
        }
        self.assertEqual(document.ocr_status, 'completed')
        self.assertEqual(document.certificate_metadata, expected_metadata)
        self.assertEqual(document.extracted_text, json.dumps(expected_metadata, ensure_ascii=False))
        self.assertEqual(document.certificate_verification_status, 'unaccredited')
        self.assertFalse(document.certificate_issuer_accredited)

    def test_document_mime_detection_recognizes_pdf_jpeg_and_png(self):
        self.assertEqual(_detect_document_mime_type(b'%PDF-1.7'), 'application/pdf')
        self.assertEqual(_detect_document_mime_type(b'\xff\xd8\xff\xe0'), 'image/jpeg')
        self.assertEqual(_detect_document_mime_type(b'\x89PNG\r\n\x1a\n'), 'image/png')
        self.assertIsNone(_detect_document_mime_type(b'unknown'))

    @patch('core.upload_views.gemini_service.extract_certificate_metadata', new_callable=AsyncMock)
    def test_empty_certificate_metadata_is_not_marked_completed(self, extract_metadata):
        extract_metadata.return_value = {
            'recipient_name': '',
            'title': '',
            'issuer': '',
            'contact_hours': '',
            'issue_date': '',
            'serial_id': '',
            'competencies': [],
        }
        document = ApplicantDocument.objects.create(
            application=self.application,
            document_type='certificate',
            file_name='certificate.pdf',
            file_path='docs/certificate.pdf',
            ocr_status='pending',
        )

        process_certificate_extraction_sync(document.id, file_bytes=b'%PDF-1.7')

        document.refresh_from_db()
        self.assertEqual(document.ocr_status, 'failed')
        self.assertIn('No certificate fields were detected', document.ocr_error)
        self.assertEqual(document.certificate_verification_status, 'incomplete')

    @patch('core.upload_views.gemini_service.extract_certificate_metadata', new_callable=AsyncMock)
    def test_certificate_reprocess_removes_null_characters_before_saving(self, extract_metadata):
        from .models import CertificateAuditLog

        extract_metadata.return_value = {
            'recipient_name': 'Alex Example',
            'title': 'TESDA\x00 Certificate',
            'issuer': 'TESDA\x00 Region VII',
            'contact_hours': '',
            'issue_date': '',
            'serial_id': 'TESDA\x00-2026-01',
            'competencies': ['Install systems\x00', 'Configure networks'],
        }
        document = ApplicantDocument.objects.create(
            application=self.application,
            document_type='certificate',
            file_name='certificate.pdf',
            file_path='docs/certificate.pdf',
            ocr_status='pending',
        )

        process_certificate_extraction_sync(
            document.id,
            file_bytes=b'%PDF-1.7',
            actor=self.user,
            force_log=True,
        )

        document.refresh_from_db()
        self.assertEqual(document.ocr_status, 'completed')
        self.assertEqual(document.certificate_metadata['title'], 'TESDA Certificate')
        self.assertEqual(document.certificate_metadata['issuer'], 'TESDA Region VII')
        self.assertEqual(
            document.certificate_metadata['competencies'],
            ['Install systems', 'Configure networks'],
        )
        audit_metadata = list(
            CertificateAuditLog.objects.filter(document=document).values_list('metadata', flat=True)
        )
        self.assertNotIn('\x00', json.dumps(audit_metadata, ensure_ascii=False))

    def test_certificate_verification_matches_registered_alias(self):
        issuer = AccreditedIssuer.objects.create(
            issuer_name='Cebu Technical Institute',
            aliases=['CTI Training Center'],
            is_active=True,
        )

        result = verify_certificate_metadata({
            'issuer': 'cti training-center',
            'serial_id': 'CTI-2026-001',
        })

        self.assertEqual(result['status'], 'verified')
        self.assertTrue(result['issuer_accredited'])
        self.assertEqual(result['verified_issuer'], issuer.issuer_name)

    def test_certificate_verification_is_incomplete_when_serial_id_is_missing(self):
        AccreditedIssuer.objects.create(issuer_name='Cebu Technical Institute', is_active=True)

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
            certificate_metadata={'title': 'First Aid Training'},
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
        self.assertEqual(response.data['certificate_metadata']['title'], 'First Aid Training')
        self.assertEqual(response.data['scan_dpi'], 120)
        self.assertIn('re-upload', response.data['legibility_warning'].lower())

    def test_gemini_error_redaction_removes_configured_api_key(self):
        with patch.object(gemini_service, 'api_key', 'test-api-key'):
            message = gemini_service._redact_api_key(
                'Request failed using test-api-key'
            )

        self.assertNotIn('test-api-key', message)
        self.assertIn('[REDACTED]', message)

    def test_gemini_tries_next_model_after_model_quota_is_exceeded(self):
        generate_content = Mock(side_effect=[
            RuntimeError('429 RESOURCE_EXHAUSTED quota exceeded'),
            SimpleNamespace(text='fallback response'),
        ])
        client = SimpleNamespace(
            models=SimpleNamespace(generate_content=generate_content),
        )

        with patch.object(gemini_service, '_get_client', return_value=client), \
                patch.object(gemini_service, '_circuit_breaker_until', 0):
            response = async_to_sync(gemini_service._generate)(['test prompt'])

        self.assertEqual(response, 'fallback response')
        self.assertEqual(generate_content.call_count, 2)
        self.assertEqual(
            generate_content.call_args_list[1].kwargs['model'],
            GEMINI_FALLBACK_MODELS[0],
        )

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

    @patch('core.gemini_service._extract_local_text', return_value=(
        'CERTIFICATE OF COMPLETION\n'
        'This is to certify that Juan Dela Cruz\n'
        'Course: Fundamentals of Cloud Computing\n'
        'Issued by: TESDA Region VII\n'
        'Certificate No: TESDA-2024-00123\n'
    ))
    @patch.object(gemini_service, '_generate', new_callable=AsyncMock)
    def test_certificate_extraction_skips_gemini_when_local_ocr_is_complete(self, _generate, _extract_text):
        with patch.dict(os.environ, {'CERTIFICATE_EXTRACTION_MODE': 'local_first'}):
            metadata = async_to_sync(gemini_service.extract_certificate_metadata)(
                base64.b64encode(b'certificate-image').decode('ascii')
            )

        _generate.assert_not_called()
        self.assertEqual(metadata['title'], 'Fundamentals of Cloud Computing')
        self.assertEqual(metadata['issuer'], 'TESDA Region VII')
        self.assertEqual(metadata['serial_id'], 'TESDA-2024-00123')

    @patch('core.gemini_service._extract_local_text', return_value=(
        'CERTIFICATE OF COMPLETION\n'
        'Issued by: ABC Training Center\n'
    ))
    @patch.object(
        gemini_service, '_generate', new_callable=AsyncMock,
        return_value='{"title": "Web Development Bootcamp", "issuer": "ABC Training Center", "serial_id": "ABC-778"}',
    )
    def test_certificate_extraction_falls_back_to_gemini_when_local_ocr_is_incomplete(self, _generate, _extract_text):
        with patch.dict(os.environ, {'CERTIFICATE_EXTRACTION_MODE': 'local_first'}):
            metadata = async_to_sync(gemini_service.extract_certificate_metadata)(
                base64.b64encode(b'certificate-image').decode('ascii')
            )

        _generate.assert_called_once()
        self.assertEqual(metadata['title'], 'Web Development Bootcamp')
        self.assertEqual(metadata['serial_id'], 'ABC-778')

    @patch('core.gemini_service._extract_local_text', return_value='Issued by: ABC Training Center\n')
    @patch.object(gemini_service, '_generate', new_callable=AsyncMock)
    def test_certificate_extraction_local_only_never_calls_gemini(self, _generate, _extract_text):
        with patch.dict(os.environ, {'CERTIFICATE_EXTRACTION_MODE': 'local_only'}):
            metadata = async_to_sync(gemini_service.extract_certificate_metadata)(
                base64.b64encode(b'certificate-image').decode('ascii')
            )

        _generate.assert_not_called()
        self.assertEqual(metadata['issuer'], 'ABC Training Center')
        self.assertEqual(metadata['serial_id'], '')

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


class CertificateAuditTrailTests(TestCase):
    def setUp(self):
        self.applicant = User.objects.create_user(
            email='cert-applicant@example.com',
            password='TestPass123!',
            full_name='Pedro Reyes',
            role='applicant',
        )
        self.evaluator = User.objects.create_user(
            email='cert-evaluator@citu.edu',
            password='TestPass123!',
            full_name='Dr. Maria Santos',
            role='evaluator',
        )
        self.admin = User.objects.create_user(
            email='cert-admin@citu.edu',
            password='TestPass123!',
            full_name='Juan Dela Cruz',
            role='admin',
        )
        self.program = Program.objects.create(
            code='BSIT',
            name='Bachelor of Science in Information Technology',
        )
        from .models import CurriculumSubject
        self.csit321 = CurriculumSubject.objects.create(
            program=self.program,
            code='CSIT321',
            title='Applications Development and Emerging Technologies',
            description='Cloud & Emerging Tech',
            units=3,
            year=3,
            semester=1,
        )
        self.it344 = CurriculumSubject.objects.create(
            program=self.program,
            code='IT344',
            title='Systems Administration and Maintenance',
            description='Sysadmin',
            units=3,
            year=3,
            semester=2,
        )
        self.application = Application.objects.create(
            applicant=self.applicant,
            program=self.program,
            status='draft',
        )
        self.factory = APIRequestFactory()

    def test_audit_json_fields_strip_null_characters_before_postgres_save(self):
        from .audit_log_service import audit_log_service, ACTION_CERTIFICATE_EXTRACTION

        entry = audit_log_service.log_action(
            action=ACTION_CERTIFICATE_EXTRACTION,
            rationale='Extracted title with \x00 invalid character.',
            application=self.application,
            new_state={'title': 'Certificate\x00 title'},
            metadata={'issuer': 'TESDA\x00 Region VII'},
        )

        self.assertNotIn('\x00', entry.rationale)
        self.assertEqual(entry.new_state, {'title': 'Certificate title'})
        self.assertEqual(entry.metadata, {'issuer': 'TESDA Region VII'})

    def tearDown(self):
        if getattr(self.application, 'pk', None):
            for document in ApplicantDocument.objects.filter(application_id=self.application.pk):
                if default_storage.exists(document.file_path):
                    default_storage.delete(document.file_path)
        for path in getattr(self, '_uploaded_paths', []):
            if default_storage.exists(path):
                default_storage.delete(path)

    def _upload_certificate(self, file_name='AWS_Solutions_Architect_Certificate.pdf', content=None):
        raw = content or (
            b'%PDF-1.7\nAWS Certified Solutions Architect Associate\n'
            b'Credential ID: AWS-VERIFIED-99120\n'
            b'Total Guided Learning Hours: 65 hours\n'
            b'Issue Date: 2024-03-15 Expiry Date: 2027-03-15\n'
        )
        request = self.factory.post(
            '/api/upload/document/',
            {
                'application_id': str(self.application.id),
                'document_type': 'certificate',
                'file_name': file_name,
                'file_data': base64.b64encode(raw).decode('ascii'),
                'mime_type': 'application/pdf',
            },
            format='json',
        )
        force_authenticate(request, user=self.applicant)
        with patch('core.upload_views.OCR_EXECUTOR.submit') as submit:
            response = upload_document(request)
        self.certificate_submit_mock = submit
        if response.status_code == 201 and response.data.get('file_path'):
            self._uploaded_paths = getattr(self, '_uploaded_paths', []) + [response.data['file_path']]
        return response

    def _extracted_certificate_metadata(self):
        return {
            'recipient_name': 'Alex Example',
            'title': 'AWS Certified Solutions Architect Associate',
            'issuer': 'Amazon Web Services',
            'contact_hours': '65 hours',
            'issue_date': '2024-03-15',
            'serial_id': 'AWS-VERIFIED-99120',
            'competencies': ['Cloud architecture'],
        }

    @patch('core.upload_views.gemini_service.extract_certificate_metadata', new_callable=AsyncMock)
    def test_certificate_upload_logs_immutable_extraction_and_cvs_entries(self, extract_metadata):
        from .audit_log_service import audit_log_service
        from .models import CertificateAuditLog

        AccreditedIssuer.objects.create(issuer_name='Amazon Web Services', is_active=True)
        extract_metadata.return_value = self._extracted_certificate_metadata()
        resp = self._upload_certificate()
        self.assertEqual(resp.status_code, 201)
        self.assertEqual(resp.data['ocr_status'], 'pending')
        self.certificate_submit_mock.assert_called_once()

        process_certificate_extraction_sync(
            resp.data['id'],
            actor=self.applicant,
            force_log=True,
        )

        logs = list(audit_log_service.get_application_audit_logs(self.application.id))
        actions = [entry.action for entry in logs]
        self.assertEqual(actions, ['certificate_uploaded', 'certificate_extraction', 'cvs_scored'])

        cvs_entry = logs[2]
        self.assertEqual(cvs_entry.cvs_score, 96.0)
        self.assertEqual(cvs_entry.credential_id, 'AWS-VERIFIED-99120')
        self.assertEqual(cvs_entry.user_id_snapshot, str(self.applicant.id))
        self.assertTrue(cvs_entry.rationale)

        # Verify hash chain integrity
        verification = audit_log_service.verify_chain()
        self.assertTrue(verification['valid'])
        self.assertEqual(verification['total_entries'], 3)

        # Verify immutability guards on model and QuerySet
        with self.assertRaises(PermissionError):
            cvs_entry.rationale = 'Tampered rationale'
            cvs_entry.save()

        with self.assertRaises(PermissionError):
            cvs_entry.delete()

        with self.assertRaises(PermissionError):
            CertificateAuditLog.objects.filter(id=cvs_entry.id).update(rationale='Bulk tampered')

        with self.assertRaises(PermissionError):
            CertificateAuditLog.objects.all().delete()

    @patch('core.upload_views.gemini_service.extract_certificate_metadata', new_callable=AsyncMock)
    def test_evaluator_override_requires_rationale_and_logs_state_diff(self, extract_metadata):
        from .audit_log_service import audit_log_service
        from .upload_views import get_certificate_valuation, save_certificate_audit_decision

        extract_metadata.return_value = self._extracted_certificate_metadata()
        upload_resp = self._upload_certificate()
        doc_id = upload_resp.data['id']
        process_certificate_extraction_sync(doc_id, actor=self.applicant, force_log=True)
        extract_metadata.reset_mock()

        # Valuation endpoint should not duplicate initial extraction/CVS logs or re-run extraction
        val_req = self.factory.get(f'/api/applications/{self.application.id}/certificate-valuation/')
        force_authenticate(val_req, user=self.evaluator)
        val_resp = get_certificate_valuation(val_req, self.application.id)
        self.assertEqual(val_resp.status_code, 200)
        extract_metadata.assert_not_called()
        self.assertEqual(len(val_resp.data['audit_logs']), 3)
        self.assertTrue(val_resp.data['audit_chain_status']['valid'])

        # Override without rationale must fail with 400
        bad_req = self.factory.post(
            f'/api/applications/{self.application.id}/certificate-valuation/audit/',
            {
                'document_id': doc_id,
                'curriculum_code': 'IT344',
                'previous_curriculum_code': 'CSIT321',
                'decision': 'overridden',
                'rationale': '   ',
            },
            format='json',
        )
        force_authenticate(bad_req, user=self.evaluator)
        bad_resp = save_certificate_audit_decision(bad_req, self.application.id)
        self.assertEqual(bad_resp.status_code, 400)

        # Override with rationale succeeds and records immutable entry
        ok_req = self.factory.post(
            f'/api/applications/{self.application.id}/certificate-valuation/audit/',
            {
                'document_id': doc_id,
                'curriculum_code': 'IT344',
                'previous_curriculum_code': 'CSIT321',
                'decision': 'overridden',
                'rationale': 'Cloud operations competencies map more closely to IT344 Systems Administration.',
                'cvs_score': 96,
            },
            format='json',
        )
        force_authenticate(ok_req, user=self.evaluator)
        ok_resp = save_certificate_audit_decision(ok_req, self.application.id)
        self.assertEqual(ok_resp.status_code, 200)
        audit_entry = ok_resp.data['audit_entry']
        self.assertEqual(audit_entry['action'], 'evaluator_override')
        self.assertEqual(audit_entry['user_id'], str(self.evaluator.id))
        self.assertEqual(audit_entry['previous_state']['curriculum_code'], 'CSIT321')
        self.assertEqual(audit_entry['new_state']['curriculum_code'], 'IT344')
        self.assertIn('IT344', audit_entry['rationale'])
        self.assertTrue(audit_log_service.verify_chain()['valid'])

        # Rejection without reason must fail with 400
        bad_reject_req = self.factory.post(
            f'/api/applications/{self.application.id}/certificate-valuation/audit/',
            {
                'document_id': doc_id,
                'curriculum_code': 'CSIT321',
                'decision': 'rejected',
                'rationale': '   ',
            },
            format='json',
        )
        force_authenticate(bad_reject_req, user=self.evaluator)
        bad_reject_resp = save_certificate_audit_decision(bad_reject_req, self.application.id)
        self.assertEqual(bad_reject_resp.status_code, 400)

        # Rejection with mandatory reason succeeds and logs immutable match_rejected entry
        ok_reject_req = self.factory.post(
            f'/api/applications/{self.application.id}/certificate-valuation/audit/',
            {
                'document_id': doc_id,
                'curriculum_code': 'CSIT321',
                'decision': 'rejected',
                'rationale': 'Certificate competencies do not align with CIT-U BSIT syllabus.',
            },
            format='json',
        )
        force_authenticate(ok_reject_req, user=self.evaluator)
        ok_reject_resp = save_certificate_audit_decision(ok_reject_req, self.application.id)
        self.assertEqual(ok_reject_resp.status_code, 200)
        self.assertEqual(ok_reject_resp.data['audit_entry']['action'], 'match_rejected')
        self.assertIn('syllabus', ok_reject_resp.data['audit_entry']['rationale'])
        self.assertTrue(audit_log_service.verify_chain()['valid'])

    @patch('core.upload_views.gemini_service.extract_certificate_metadata', new_callable=AsyncMock)
    def test_application_audit_logs_and_admin_qa_export_rbac(self, extract_metadata):
        from .audit_views import (
            admin_qa_audit_export,
            admin_qa_audit_logs,
            admin_verify_audit_chain,
            get_application_audit_logs,
        )
        from .upload_views import record_uat_feedback

        extract_metadata.return_value = self._extracted_certificate_metadata()
        upload_response = self._upload_certificate()
        process_certificate_extraction_sync(
            upload_response.data['id'],
            actor=self.applicant,
            force_log=True,
        )

        # Record UAT feedback
        uat_req = self.factory.post(
            '/api/certificate-review/uat-feedback/',
            {
                'application_id': str(self.application.id),
                'sus_score': 87.5,
                'turnaround_seconds': 32,
                'comments': 'Smooth split-screen workflow',
            },
            format='json',
        )
        force_authenticate(uat_req, user=self.evaluator)
        uat_resp = record_uat_feedback(uat_req)
        self.assertEqual(uat_resp.status_code, 200)
        self.assertEqual(uat_resp.data['sample_size_n'], 1)
        self.assertGreaterEqual(uat_resp.data['turnaround_reduction_pct'], 70.0)

        # Applicant blocked before finalization
        app_logs_req = self.factory.get(f'/api/applications/{self.application.id}/audit-logs/')
        force_authenticate(app_logs_req, user=self.applicant)
        self.assertEqual(get_application_audit_logs(app_logs_req, self.application.id).status_code, 403)

        # Applicant allowed after finalization (for PDF report inclusion)
        self.application.status = 'finalized'
        self.application.save(update_fields=['status'])
        final_resp = get_application_audit_logs(app_logs_req, self.application.id)
        self.assertEqual(final_resp.status_code, 200)
        self.assertEqual(final_resp.data['total_entries'], 4)
        self.assertTrue(final_resp.data['chain_verification']['valid'])

        # Non-admin blocked from Admin QA export
        non_admin_req = self.factory.get('/api/admin/qa-audit-logs/')
        force_authenticate(non_admin_req, user=self.evaluator)
        self.assertEqual(admin_qa_audit_logs(non_admin_req).status_code, 403)

        # Admin JSON & CSV QA export succeed
        admin_req = self.factory.get('/api/admin/qa-audit-logs/')
        force_authenticate(admin_req, user=self.admin)
        admin_resp = admin_qa_audit_logs(admin_req)
        self.assertEqual(admin_resp.status_code, 200)
        self.assertEqual(admin_resp.data['total_entries'], 4)
        self.assertTrue(admin_resp.data['chain_verification']['valid'])
        self.assertEqual(admin_resp.data['uat_metrics']['recorded_sessions'], 1)

        csv_req = self.factory.get('/api/admin/qa-audit-logs/export/?export_format=csv')
        force_authenticate(csv_req, user=self.admin)
        csv_resp = admin_qa_audit_export(csv_req)
        self.assertEqual(csv_resp.status_code, 200)
        csv_text = csv_resp.content.decode('utf-8')
        self.assertIn('Entry ID,Timestamp (UTC),Application ID', csv_text)
        self.assertIn('certificate_extraction', csv_text)
        self.assertIn('cvs_scored', csv_text)
        self.assertIn('AWS-VERIFIED-99120', csv_text)

        verify_req = self.factory.get('/api/admin/qa-audit-logs/verify/')
        force_authenticate(verify_req, user=self.admin)
        verify_resp = admin_verify_audit_chain(verify_req)
        self.assertEqual(verify_resp.status_code, 200)
        self.assertTrue(verify_resp.data['valid'])

    @patch('core.upload_views.gemini_service.extract_certificate_metadata', new_callable=AsyncMock)
    def test_audit_logs_persist_if_application_is_deleted(self, extract_metadata):
        from .audit_log_service import audit_log_service

        extract_metadata.return_value = self._extracted_certificate_metadata()
        upload_response = self._upload_certificate()
        process_certificate_extraction_sync(
            upload_response.data['id'],
            actor=self.applicant,
            force_log=True,
        )
        app_id = str(self.application.id)
        self.application.delete()

        remaining = list(audit_log_service.get_application_audit_logs(app_id))
        self.assertEqual(len(remaining), 3)
        self.assertIsNone(remaining[0].application)
        self.assertEqual(remaining[0].application_reference, app_id)
        self.assertTrue(audit_log_service.verify_chain()['valid'])

    @patch('core.upload_views.gemini_service.extract_certificate_metadata', new_callable=AsyncMock)
    def test_unaccredited_issuer_is_not_scored_as_authenticated(self, extract_metadata):
        from .upload_views import get_certificate_valuation

        extract_metadata.return_value = {
            'recipient_name': 'Pedro Reyes',
            'title': 'Intro to Networking Seminar',
            'issuer': 'ABC Training Center',
            'contact_hours': '8 hours',
            'issue_date': '2025-06-01',
            'serial_id': 'ABC-778',
            'competencies': ['Cabling basics'],
        }
        upload_resp = self._upload_certificate(
            file_name='network_seminar.pdf',
            content=b'%PDF-1.7\nIntro to Networking Seminar\n',
        )
        process_certificate_extraction_sync(upload_resp.data['id'], actor=self.applicant, force_log=True)

        val_req = self.factory.get(f'/api/applications/{self.application.id}/certificate-valuation/')
        force_authenticate(val_req, user=self.evaluator)
        cert = get_certificate_valuation(val_req, self.application.id).data['certificates'][0]

        self.assertEqual(cert['verification']['status'], 'unaccredited')
        self.assertEqual(cert['metadata']['title'], 'Intro to Networking Seminar')
        self.assertEqual(cert['metadata']['issuer'], 'ABC Training Center')
        self.assertEqual(cert['metadata']['credential_id'], 'ABC-778')
        self.assertEqual(cert['metadata']['guided_hours'], 8)
        self.assertEqual(cert['metadata']['status'], 'Issuer Not Accredited')
        self.assertEqual(cert['cvs_breakdown']['authenticity_score'], 6)
        self.assertEqual(cert['cvs_breakdown']['unit_valuation_score'], 0)
        self.assertLess(cert['cvs_breakdown']['total_cvs_score'], 80)
        self.assertIn('Manual issuer verification', cert['cvs_breakdown']['ched_recommendation'])
        self.assertFalse(cert['ched_qa_audit']['primary_source_verified'])
        self.assertFalse(cert['ched_qa_audit']['unit_sufficiency_validated'])
        self.assertEqual(cert['ched_qa_audit']['status'], 'needs_review')

    @patch('core.upload_views.gemini_service.extract_certificate_metadata', new_callable=AsyncMock)
    def test_valuation_view_does_not_extract_or_log_pending_certificates(self, extract_metadata):
        from .audit_log_service import audit_log_service
        from .upload_views import get_certificate_valuation

        self._upload_certificate()

        val_req = self.factory.get(f'/api/applications/{self.application.id}/certificate-valuation/')
        force_authenticate(val_req, user=self.evaluator)
        cert = get_certificate_valuation(val_req, self.application.id).data['certificates'][0]

        extract_metadata.assert_not_called()
        self.assertEqual(cert['extraction_status'], 'pending')
        self.assertEqual(cert['metadata']['issuer'], '')
        self.assertEqual(cert['metadata']['credential_id'], '')
        actions = [
            entry.action for entry in audit_log_service.get_application_audit_logs(self.application.id)
        ]
        self.assertEqual(actions, ['certificate_uploaded'])


class CertificateValuationScoringTests(SimpleTestCase):
    def metadata(self, **overrides):
        values = {
            'certificate_title': 'Applied Programming',
            'issuer_name': 'Sample Institute',
            'issuer_tier': 'recognized_hei',
            'issue_date': date(2022, 1, 1),
            'contact_hours': Decimal('27'),
            'assessment_rigor': 'written_exam',
            'verification_note': 'Checked against the signed certificate.',
        }
        values.update(overrides)
        return values

    def test_weighted_score_includes_per_criterion_breakdown(self):
        result = calculate_certificate_value(
            self.metadata(),
            today=date(2026, 1, 1),
        )

        self.assertEqual(result['total_score'], Decimal('72.50'))
        self.assertEqual(result['criterion_breakdown']['contact_hours']['score'], 50.0)
        self.assertEqual(
            result['criterion_breakdown']['contact_hours']['benchmark_hours'],
            54.0,
        )
        self.assertEqual(
            result['criterion_breakdown']['contact_hours']['weighted_points'],
            12.5,
        )
        self.assertEqual(result['rubric_version'], '1.0')

    def test_contact_hours_score_caps_at_ched_benchmark(self):
        result = calculate_certificate_value(
            self.metadata(contact_hours=Decimal('80')),
            today=date(2026, 1, 1),
        )

        self.assertEqual(result['criterion_breakdown']['contact_hours']['score'], 100.0)

    def test_future_issue_date_is_rejected(self):
        with self.assertRaisesMessage(ValueError, 'Issue date cannot be in the future.'):
            calculate_certificate_value(
                self.metadata(issue_date=date(2027, 1, 1)),
                today=date(2026, 1, 1),
            )

    @override_settings(CERTIFICATE_VALUATION_RUBRIC={
        'version': 'invalid',
        'weights': {
            'issuer_tier': 30,
            'contact_hours': 25,
            'assessment_rigor': 30,
            'recency': 10,
        },
    })
    def test_invalid_rubric_weights_fail_loudly(self):
        with self.assertRaisesMessage(RubricConfigurationError, 'must sum to 100'):
            calculate_certificate_value(self.metadata(), today=date(2026, 1, 1))


class CertificateSubjectMatcherTests(SimpleTestCase):
    @unittest.skipIf(np is None, 'numpy is not installed in this environment')
    @patch('core.certificate_subject_matcher._encode_curriculum')
    @patch('core.certificate_subject_matcher._load_model')
    def test_ranks_top_matches_and_applies_similarity_classes(
        self,
        load_model,
        encode_curriculum,
    ):
        model = load_model.return_value
        model.encode.return_value = np.array([[1.0, 0.0]], dtype=np.float32)
        encode_curriculum.return_value = np.array([
            [0.85, 0.0],
            [0.70, 0.0],
            [0.50, 0.0],
            [0.39, 0.0],
        ], dtype=np.float32)
        subjects = [
            {'id': f'00000000-0000-0000-0000-{index:012d}', 'code': f'IT{index}', 'title': f'Course {index}', 'description': 'Course description'}
            for index in range(1, 5)
        ]

        results = rank_certificate_subjects(
            'Programming, testing, and database competencies',
            subjects,
            configuration={
                'model': 'test-model',
                'full_credit_threshold': 0.80,
                'partial_credit_threshold': 0.60,
                'portfolio_support_threshold': 0.40,
                'top_k': 3,
            },
        )

        self.assertEqual([item['rank'] for item in results], [1, 2, 3])
        self.assertEqual(
            [item['recommendation_class'] for item in results],
            ['full_credit', 'partial_credit', 'portfolio_support'],
        )
        self.assertEqual(len(results), 3)

    @unittest.skipIf(np is None, 'numpy is not installed in this environment')
    @patch('core.certificate_subject_matcher._encode_curriculum')
    @patch('core.certificate_subject_matcher._load_model')
    def test_returns_below_threshold_candidates_for_manual_review(
        self,
        load_model,
        encode_curriculum,
    ):
        load_model.return_value.encode.return_value = np.array([[1.0, 0.0]], dtype=np.float32)
        encode_curriculum.return_value = np.array([
            [0.39, 0.0],
            [0.36, 0.0],
            [0.33, 0.0],
            [0.20, 0.0],
        ], dtype=np.float32)
        subjects = [
            {'id': f'00000000-0000-0000-0000-{index:012d}', 'code': f'IT{index}', 'title': f'Course {index}', 'description': 'Course description'}
            for index in range(1, 5)
        ]

        results = rank_certificate_subjects(
            'Cloud architecture, security, and DevOps competencies',
            subjects,
            configuration={
                'model': 'test-model',
                'full_credit_threshold': 0.80,
                'partial_credit_threshold': 0.60,
                'portfolio_support_threshold': 0.40,
                'top_k': 3,
            },
        )

        self.assertEqual(len(results), 3)
        self.assertTrue(all(item['below_threshold'] for item in results))
        self.assertTrue(all(item['recommendation_class'] == 'review_only' for item in results))
        self.assertTrue(all('review only' in item['recommendation_label'].lower() for item in results))

    def test_requires_course_identity_fields(self):
        with self.assertRaisesMessage(ValueError, 'id, code, and title'):
            rank_certificate_subjects(
                'Programming, testing, and database competencies',
                [{'id': 'course-1', 'code': '', 'title': '', 'description': 'Course description'}],
                configuration={
                    'model': 'test-model',
                    'full_credit_threshold': 0.80,
                    'partial_credit_threshold': 0.60,
                    'portfolio_support_threshold': 0.40,
                    'top_k': 3,
                },
            )


class CertificateValuationApiTests(TestCase):
    def setUp(self):
        self.applicant = User.objects.create_user(
            email='certificate-applicant@example.com',
            password='TestPass123!',
            full_name='Certificate Applicant',
        )
        self.evaluator = User.objects.create_user(
            email='certificate-evaluator@example.com',
            password='TestPass123!',
            full_name='Certificate Evaluator',
            role='evaluator',
        )
        self.application = Application.objects.create(
            applicant=self.applicant,
            program=Program.objects.create(code='BSIT', name='Certificate Test'),
            status='submitted',
        )
        self.document = ApplicantDocument.objects.create(
            application=self.application,
            document_type='certificate',
            file_name='training-certificate.pdf',
            file_path='missing-training-certificate.pdf',
            file_size=0,
        )
        self.factory = APIRequestFactory()
        self.payload = {
            'certificate_title': 'Applied Programming',
            'competency_descriptors': 'Programming, testing, database design, and software development competencies.',
            'issuer_name': 'Sample Institute',
            'issuer_tier': 'government_accredited',
            'issue_date': timezone.localdate().isoformat(),
            'contact_hours': '54',
            'assessment_rigor': 'exam_and_practical',
            'verification_note': 'Issuer and course details checked against the certificate.',
            'confirm_verified': True,
        }

    def value_document(self, document, actor, payload):
        request = self.factory.post(
            f'/api/documents/{document.id}/value-certificate/',
            payload,
            format='json',
        )
        force_authenticate(request, user=actor)
        view = ApplicantDocumentViewSet.as_view({'post': 'value_certificate'})
        return view(request, pk=str(document.id))

    def match_document(self, document, actor):
        request = self.factory.post(
            f'/api/documents/{document.id}/match-certificate/',
            {},
            format='json',
        )
        force_authenticate(request, user=actor)
        view = ApplicantDocumentViewSet.as_view({'post': 'match_certificate'})
        return view(request, pk=str(document.id))

    def test_verified_certificate_is_scored_and_saved(self):
        response = self.value_document(self.document, self.evaluator, self.payload)

        self.assertEqual(response.status_code, 200)
        valuation = CertificateValuation.objects.get(document=self.document)
        self.assertEqual(valuation.total_score, Decimal('100.00'))
        self.assertEqual(valuation.verified_by, self.evaluator)
        self.assertEqual(
            response.data['certificate_valuation']['criterion_breakdown']['contact_hours']['benchmark_hours'],
            54.0,
        )

    def test_unverified_metadata_is_rejected(self):
        payload = {**self.payload, 'confirm_verified': False}

        response = self.value_document(self.document, self.evaluator, payload)

        self.assertEqual(response.status_code, 400)
        self.assertFalse(CertificateValuation.objects.filter(document=self.document).exists())

    def test_applicant_cannot_value_certificate(self):
        response = self.value_document(self.document, self.applicant, self.payload)

        self.assertEqual(response.status_code, 403)
        self.assertFalse(CertificateValuation.objects.filter(document=self.document).exists())

    @patch('core.views.rank_certificate_subjects')
    def test_matching_excludes_courses_already_credited_to_tor(self, rank_subjects):
        self.value_document(self.document, self.evaluator, self.payload)
        credited_course = CurriculumSubject.objects.create(
            program=self.application.program,
            code='IT101',
            title='Foundations of IT',
            description='Core IT concepts',
            units=3,
            year=1,
            semester=1,
        )
        recommended_course = CurriculumSubject.objects.create(
            program=self.application.program,
            code='IT102',
            title='Programming Fundamentals',
            description='Programming and testing',
            units=3,
            year=1,
            semester=1,
        )
        SubjectMatch.objects.create(
            application=self.application,
            curriculum_subject=credited_course,
            source='tor',
            status='approved',
        )
        rank_subjects.return_value = [
            {
                'curriculum_subject_id': str(credited_course.id),
                'curriculum_code': credited_course.code,
                'curriculum_title': credited_course.title,
                'cosine_similarity': 0.91,
                'confidence': 91.0,
                'recommendation_class': 'full_credit',
                'recommendation_label': 'Full Credit',
                'rank': 1,
            },
            {
                'curriculum_subject_id': str(recommended_course.id),
                'curriculum_code': recommended_course.code,
                'curriculum_title': recommended_course.title,
                'cosine_similarity': 0.72,
                'confidence': 72.0,
                'recommendation_class': 'partial_credit',
                'recommendation_label': 'Partial Credit',
                'rank': 2,
            },
        ]

        response = self.match_document(self.document, self.evaluator)

        self.assertEqual(response.status_code, 200)
        valuation = CertificateValuation.objects.get(document=self.document)
        self.assertEqual(
            [item['curriculum_subject_id'] for item in valuation.subject_recommendations],
            [str(recommended_course.id)],
        )
        self.assertEqual(valuation.subject_recommendations[0]['rank'], 1)
        self.assertEqual(valuation.recommendation_model, 'sentence-transformers/all-MiniLM-L6-v2')
        self.assertIsNotNone(valuation.recommendations_generated_at)
        self.assertEqual(
            response.data['excluded_credited_subjects'][0]['curriculum_code'],
            credited_course.code,
        )
        rank_subjects.assert_called_once()

    @patch('core.views.rank_certificate_subjects')
    def test_applicant_cannot_run_certificate_matcher(self, rank_subjects):
        self.value_document(self.document, self.evaluator, self.payload)

        response = self.match_document(self.document, self.applicant)

        self.assertEqual(response.status_code, 403)
        rank_subjects.assert_not_called()

    @patch('core.views.rank_certificate_subjects')
    def test_matcher_unavailability_is_reported_as_service_unavailable(self, rank_subjects):
        self.value_document(self.document, self.evaluator, self.payload)
        CurriculumSubject.objects.create(
            program=self.application.program,
            code='IT101',
            title='Foundations of IT',
            description='Core IT concepts',
            units=3,
            year=1,
            semester=1,
        )
        rank_subjects.side_effect = CertificateMatcherUnavailable('not installed')

        response = self.match_document(self.document, self.evaluator)

        self.assertEqual(response.status_code, 503)
        self.assertIn('Sentence-BERT model is unavailable', response.data['error'])

    def test_credited_certificate_cannot_be_revalued_below_credit_threshold(self):
        response = self.value_document(self.document, self.evaluator, self.payload)
        self.assertEqual(response.status_code, 200)

        valuation = CertificateValuation.objects.get(document=self.document)
        course = CurriculumSubject.objects.create(
            program=self.application.program,
            code='CERT101',
            title='Certificate Test Course',
            description='Test',
            units=3,
            year=1,
            semester=1,
        )
        SubjectMatch.objects.create(
            application=self.application,
            curriculum_subject=course,
            certificate_valuation=valuation,
            source='certification',
            status='approved',
        )

        response = self.value_document(
            self.document,
            self.evaluator,
            {**self.payload, 'contact_hours': '53'},
        )

        self.assertEqual(response.status_code, 409)
        valuation.refresh_from_db()
        self.assertEqual(valuation.contact_hours, Decimal('54.00'))


class ConflictSafeCreditTests(TestCase):
    def setUp(self):
        self.evaluator = User.objects.create_user(
            email='credit-evaluator@example.com',
            password='TestPass123!',
            full_name='Credit Evaluator',
            role='evaluator',
        )
        self.program = Program.objects.create(code='CREDIT', name='Credit Test Program')
        self.application = Application.objects.create(
            applicant=User.objects.create_user(
                email='credit-applicant@example.com',
                password='TestPass123!',
                full_name='Credit Applicant',
            ),
            program=self.program,
            status='submitted',
        )
        self.course = CurriculumSubject.objects.create(
            program=self.program,
            code='IT101',
            title='Foundations of IT',
            description='Foundational concepts',
            units=3,
            year=1,
            semester=1,
        )
        self.second_course = CurriculumSubject.objects.create(
            program=self.program,
            code='IT102',
            title='IT Applications',
            description='Applications',
            units=3,
            year=1,
            semester=2,
        )
        self.tor_subject = TORSubject.objects.create(
            application=self.application,
            code='C101',
            title='Foundations of IT',
            grade='1.0',
            units=3,
        )
        self.document = ApplicantDocument.objects.create(
            application=self.application,
            document_type='certificate',
            file_name='training.pdf',
            file_path='training.pdf',
        )
        self.valuation = CertificateValuation.objects.create(
            document=self.document,
            certificate_title='IT Foundations Training',
            issuer_name='Verified Training Institute',
            issuer_tier='recognized_hei',
            issue_date=timezone.localdate(),
            contact_hours=54,
            assessment_rigor='written_exam',
            verification_note='Verified against the uploaded certificate.',
            total_score=80,
            criterion_breakdown={},
            rubric_snapshot={},
            rubric_version='1.0',
            verified_by=self.evaluator,
        )
        self.factory = APIRequestFactory()

    def create_credit(self, course, **evidence):
        request = self.factory.post(
            '/api/subject-matches/',
            {
                'application_id': str(self.application.id),
                'curriculum_subject_id': str(course.id),
                **evidence,
            },
            format='json',
        )
        force_authenticate(request, user=self.evaluator)
        return SubjectMatchViewSet.as_view({'post': 'create'})(request)

    def test_certificate_cannot_duplicate_approved_tor_credit(self):
        SubjectMatch.objects.create(
            application=self.application,
            tor_subject=self.tor_subject,
            curriculum_subject=self.course,
            source='tor',
            status='approved',
        )

        response = self.create_credit(
            self.course,
            certificate_valuation_id=str(self.valuation.id),
        )

        self.assertEqual(response.status_code, 409)
        self.assertIn('already credited', response.data['error'])

    def test_work_experience_match_can_be_approved_with_nullable_related_rows(self):
        work_experience = WorkExperience.objects.create(
            application=self.application,
            company_name='Example Tech',
            job_title='Software Developer',
            years=5,
            job_description='Developed software systems.',
        )
        match = SubjectMatch.objects.create(
            application=self.application,
            work_experience=work_experience,
            curriculum_subject=self.course,
            source='work_experience',
            confidence=95,
            status='pending',
        )
        request = self.factory.post(
            f'/api/subject-matches/{match.id}/approve/',
            {'note': ''},
            format='json',
        )
        force_authenticate(request, user=self.evaluator)

        response = SubjectMatchViewSet.as_view({'post': 'approve'})(
            request,
            pk=str(match.id),
        )

        self.assertEqual(response.status_code, 200)
        match.refresh_from_db()
        self.assertEqual(match.status, 'approved')
        self.assertEqual(
            SubjectMatch.objects.filter(application=self.application, status='approved').count(),
            1,
        )

    def test_certificate_can_credit_only_one_curriculum_course(self):
        first = self.create_credit(
            self.course,
            certificate_valuation_id=str(self.valuation.id),
        )
        second = self.create_credit(
            self.second_course,
            certificate_valuation_id=str(self.valuation.id),
        )

        self.assertEqual(first.status_code, 201)
        self.assertEqual(second.status_code, 409)
        self.assertEqual(
            SubjectMatch.objects.filter(
                application=self.application,
                certificate_valuation=self.valuation,
                status__in=['approved', 'overridden'],
            ).count(),
            1,
        )

    def test_certificate_credit_requires_54_hours(self):
        self.valuation.contact_hours = 53
        self.valuation.save(update_fields=['contact_hours'])

        response = self.create_credit(
            self.course,
            certificate_valuation_id=str(self.valuation.id),
        )

        self.assertEqual(response.status_code, 400)
        self.assertIn('at least 54', response.data['error'])

    def test_tor_subject_cannot_credit_a_second_curriculum_course(self):
        SubjectMatch.objects.create(
            application=self.application,
            tor_subject=self.tor_subject,
            curriculum_subject=self.course,
            source='tor',
            status='approved',
        )

        response = self.create_credit(
            self.second_course,
            tor_subject_id=str(self.tor_subject.id),
        )

        self.assertEqual(response.status_code, 409)
        self.assertIn('one evidence item can credit only one course', response.data['error'])

    def test_approval_rejects_a_course_already_credited_by_tor(self):
        SubjectMatch.objects.create(
            application=self.application,
            tor_subject=self.tor_subject,
            curriculum_subject=self.course,
            source='tor',
            status='approved',
        )
        pending_certificate = SubjectMatch.objects.create(
            application=self.application,
            certificate_valuation=self.valuation,
            curriculum_subject=self.course,
            source='certification',
            status='pending',
        )
        request = self.factory.post(
            f'/api/subject-matches/{pending_certificate.id}/approve/',
            {},
            format='json',
        )
        force_authenticate(request, user=self.evaluator)
        response = SubjectMatchViewSet.as_view({'post': 'approve'})(
            request,
            pk=str(pending_certificate.id),
        )

        self.assertEqual(response.status_code, 409)
        pending_certificate.refresh_from_db()
        self.assertEqual(pending_certificate.status, 'pending')

    def test_override_rejects_a_course_already_credited_by_other_evidence(self):
        SubjectMatch.objects.create(
            application=self.application,
            tor_subject=self.tor_subject,
            curriculum_subject=self.course,
            source='tor',
            status='approved',
        )
        another_tor_subject = TORSubject.objects.create(
            application=self.application,
            code='C102',
            title='IT Applications',
            grade='1.0',
            units=3,
        )
        pending_match = SubjectMatch.objects.create(
            application=self.application,
            tor_subject=another_tor_subject,
            curriculum_subject=self.second_course,
            source='tor',
            status='pending',
        )
        request = self.factory.post(
            f'/api/subject-matches/{pending_match.id}/override/',
            {'curriculum_subject_id': str(self.course.id), 'status': 'approved'},
            format='json',
        )
        force_authenticate(request, user=self.evaluator)
        response = SubjectMatchViewSet.as_view({'post': 'override'})(
            request,
            pk=str(pending_match.id),
        )

        self.assertEqual(response.status_code, 409)
        pending_match.refresh_from_db()
        self.assertEqual(pending_match.curriculum_subject, self.second_course)
        self.assertEqual(pending_match.status, 'pending')

    def test_database_constraint_blocks_duplicate_active_course_credits(self):
        SubjectMatch.objects.create(
            application=self.application,
            tor_subject=self.tor_subject,
            curriculum_subject=self.course,
            source='tor',
            status='approved',
        )

        with self.assertRaises(IntegrityError):
            with transaction.atomic():
                SubjectMatch.objects.create(
                    application=self.application,
                    certificate_valuation=self.valuation,
                    curriculum_subject=self.course,
                    source='certification',
                    status='approved',
                )
