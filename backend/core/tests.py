import base64
from unittest.mock import patch

from django.core.files.storage import default_storage
from django.test import TestCase
from rest_framework.test import APIRequestFactory, force_authenticate

from .models import ApplicantDocument, Application, Program, User
from .upload_views import upload_document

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

    @patch('core.upload_views.EVALUATION_EXECUTOR.submit')
    def test_evaluation_returns_accepted_and_runs_in_background(self, submit):
        from .upload_views import process_application

        request = self.factory.post(
            '/api/application/process/',
            {'application_id': str(self.application.id)},
            format='json',
        )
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
            status='under_review',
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

    def _upload_certificate(self, file_name='AWS_Solutions_Architect_Certificate.pdf', content=None):
        raw = content or (
            b'AWS Certified Solutions Architect Associate\n'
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
                'mime_type': 'text/plain',
            },
            format='json',
        )
        force_authenticate(request, user=self.applicant)
        response = upload_document(request)
        if response.status_code == 201 and response.data.get('file_path'):
            self._uploaded_paths = getattr(self, '_uploaded_paths', []) + [response.data['file_path']]
        return response

    def test_certificate_upload_logs_immutable_extraction_and_cvs_entries(self):
        from .audit_log_service import audit_log_service
        from .models import CertificateAuditLog

        resp = self._upload_certificate()
        self.assertEqual(resp.status_code, 201)
        self.assertEqual(resp.data['ocr_status'], 'completed')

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

    def test_evaluator_override_requires_rationale_and_logs_state_diff(self):
        from .audit_log_service import audit_log_service
        from .upload_views import get_certificate_valuation, save_certificate_audit_decision

        upload_resp = self._upload_certificate()
        doc_id = upload_resp.data['id']

        # Valuation endpoint should not duplicate initial extraction/CVS logs
        val_req = self.factory.get(f'/api/applications/{self.application.id}/certificate-valuation/')
        force_authenticate(val_req, user=self.evaluator)
        val_resp = get_certificate_valuation(val_req, self.application.id)
        self.assertEqual(val_resp.status_code, 200)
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

    def test_application_audit_logs_and_admin_qa_export_rbac(self):
        from .audit_views import (
            admin_qa_audit_export,
            admin_qa_audit_logs,
            admin_verify_audit_chain,
            get_application_audit_logs,
        )
        from .upload_views import record_uat_feedback

        self._upload_certificate()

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

    def test_audit_logs_persist_if_application_is_deleted(self):
        from .audit_log_service import audit_log_service

        self._upload_certificate()
        app_id = str(self.application.id)
        self.application.delete()

        remaining = list(audit_log_service.get_application_audit_logs(app_id))
        self.assertEqual(len(remaining), 3)
        self.assertIsNone(remaining[0].application)
        self.assertEqual(remaining[0].application_reference, app_id)
        self.assertTrue(audit_log_service.verify_chain()['valid'])
