import base64

from django.urls import reverse
from django.test import TestCase
from rest_framework.test import APIClient

from .models import (
    ApplicantDocument,
    Application,
    CurriculumSubject,
    Program,
    SubjectMatch,
    TORSubject,
    User,
)


class RoleBasedAccessTests(TestCase):
    def setUp(self):
        self.applicant = User.objects.create_user(
            email='applicant-rbac@example.com',
            password='TestPass123!',
            full_name='Applicant RBAC',
        )
        self.other_applicant = User.objects.create_user(
            email='other-applicant-rbac@example.com',
            password='TestPass123!',
            full_name='Other Applicant',
        )
        self.evaluator = User.objects.create_user(
            email='evaluator-rbac@example.com',
            password='TestPass123!',
            full_name='Evaluator RBAC',
            role='evaluator',
        )
        self.admin = User.objects.create_user(
            email='admin-rbac@example.com',
            password='TestPass123!',
            full_name='Admin RBAC',
            role='admin',
        )
        self.program = Program.objects.create(code='RBAC', name='RBAC Test Program')
        self.draft_application = Application.objects.create(
            applicant=self.applicant,
            program=self.program,
            status='draft',
        )
        self.submitted_application = Application.objects.create(
            applicant=self.applicant,
            program=self.program,
            status='submitted',
        )
        self.other_application = Application.objects.create(
            applicant=self.other_applicant,
            program=self.program,
            status='submitted',
        )
        self.draft_document = self.create_document(self.draft_application, 'draft.pdf')
        self.submitted_document = self.create_document(self.submitted_application, 'submitted.pdf')
        self.other_document = self.create_document(self.other_application, 'other.pdf')
        self.client = APIClient()

    def create_document(self, application, file_name):
        return ApplicantDocument.objects.create(
            application=application,
            document_type='tor',
            file_name=file_name,
            file_path=f'missing/{file_name}',
            file_size=1,
        )

    def authenticate_as(self, user):
        self.client.force_authenticate(user=user)

    def test_application_endpoints_require_authentication(self):
        response = self.client.get(reverse('application-list'))
        self.assertEqual(response.status_code, 401)

        response = self.client.post(reverse('upload-document'), {}, format='json')
        self.assertEqual(response.status_code, 401)

    def test_registration_cannot_assign_privileged_role(self):
        response = self.client.post(
            reverse('register'),
            {
                'email': 'self-promoted@example.com',
                'password': 'TestPass123!',
                'full_name': 'Self Promoted',
                'role': 'admin',
            },
            format='json',
        )

        self.assertEqual(response.status_code, 201)
        self.assertEqual(response.data['user']['role'], 'applicant')
        self.assertEqual(User.objects.get(email='self-promoted@example.com').role, 'applicant')

    def test_django_superuser_gets_admin_role(self):
        user = User.objects.create_superuser(
            email='django-admin-rbac@example.com',
            password='TestPass123!',
            full_name='Django Admin',
        )

        self.assertEqual(user.role, 'admin')
        self.assertTrue(user.is_staff)
        self.assertTrue(user.is_superuser)

    def test_application_lists_are_scoped_by_role(self):
        url = reverse('application-list')

        self.authenticate_as(self.applicant)
        applicant_ids = {row['id'] for row in self.client.get(url).data}
        self.assertEqual(
            applicant_ids,
            {str(self.draft_application.id), str(self.submitted_application.id)},
        )
        self.assertEqual(
            self.client.get(reverse('application-detail', args=[self.other_application.id])).status_code,
            404,
        )

        self.authenticate_as(self.evaluator)
        evaluator_ids = {row['id'] for row in self.client.get(url).data}
        self.assertEqual(
            evaluator_ids,
            {str(self.submitted_application.id), str(self.other_application.id)},
        )
        self.assertEqual(
            self.client.get(reverse('application-detail', args=[self.draft_application.id])).status_code,
            404,
        )

        self.authenticate_as(self.admin)
        admin_ids = {row['id'] for row in self.client.get(url).data}
        self.assertEqual(
            admin_ids,
            {
                str(self.draft_application.id),
                str(self.submitted_application.id),
                str(self.other_application.id),
            },
        )

    def test_applicant_cannot_change_status_or_edit_after_submission(self):
        self.authenticate_as(self.applicant)
        draft_url = reverse('application-detail', args=[self.draft_application.id])
        response = self.client.patch(
            draft_url,
            {'status': 'finalized', 'phone': '12345678901'},
            format='json',
        )
        self.assertEqual(response.status_code, 200)
        self.draft_application.refresh_from_db()
        self.assertEqual(self.draft_application.status, 'draft')
        self.assertEqual(self.draft_application.phone, '12345678901')

        submitted_url = reverse('application-detail', args=[self.submitted_application.id])
        response = self.client.patch(submitted_url, {'phone': '12345678901'}, format='json')
        self.assertEqual(response.status_code, 403)

    def test_only_applicants_can_create_applications(self):
        url = reverse('application-list')
        payload = {'program_id': str(self.program.id)}

        for user in (self.evaluator, self.admin):
            self.authenticate_as(user)
            self.assertEqual(self.client.post(url, payload, format='json').status_code, 403)

        self.authenticate_as(self.applicant)
        response = self.client.post(url, payload, format='json')
        self.assertEqual(response.status_code, 201)
        self.assertEqual(response.data['applicant']['id'], str(self.applicant.id))
        self.assertEqual(response.data['status'], 'draft')

    def test_only_evaluator_can_finalize_application(self):
        url = reverse('application-finalize', args=[self.submitted_application.id])

        self.authenticate_as(self.admin)
        response = self.client.post(url, {'evaluator_note': 'Admin attempt'}, format='json')
        self.assertEqual(response.status_code, 403)

        self.authenticate_as(self.evaluator)
        response = self.client.post(url, {'evaluator_note': 'Reviewed'}, format='json')
        self.assertEqual(response.status_code, 200)
        self.submitted_application.refresh_from_db()
        self.assertEqual(self.submitted_application.status, 'finalized')

    def test_document_lists_respect_ownership_and_submission_state(self):
        url = reverse('document-list')

        self.authenticate_as(self.applicant)
        applicant_ids = {row['id'] for row in self.client.get(url).data}
        self.assertEqual(
            applicant_ids,
            {str(self.draft_document.id), str(self.submitted_document.id)},
        )

        self.authenticate_as(self.evaluator)
        evaluator_ids = {row['id'] for row in self.client.get(url).data}
        self.assertEqual(
            evaluator_ids,
            {str(self.submitted_document.id), str(self.other_document.id)},
        )

        self.authenticate_as(self.admin)
        admin_ids = {row['id'] for row in self.client.get(url).data}
        self.assertEqual(
            admin_ids,
            {
                str(self.draft_document.id),
                str(self.submitted_document.id),
                str(self.other_document.id),
            },
        )

    def test_document_upload_and_delete_follow_role_and_draft_rules(self):
        upload_url = reverse('upload-document')
        payload = {
            'application_id': str(self.draft_application.id),
            'document_type': 'certificate',
            'file_name': 'certificate.pdf',
            'file_data': base64.b64encode(b'certificate').decode('ascii'),
            'mime_type': 'application/pdf',
        }

        for user in (self.evaluator, self.admin):
            self.authenticate_as(user)
            self.assertEqual(self.client.post(upload_url, payload, format='json').status_code, 403)

        self.authenticate_as(self.applicant)
        submitted_payload = {**payload, 'application_id': str(self.submitted_application.id)}
        self.assertEqual(self.client.post(upload_url, submitted_payload, format='json').status_code, 403)

        draft_delete_url = reverse('document-detail', args=[self.draft_document.id])
        submitted_delete_url = reverse('document-detail', args=[self.submitted_document.id])
        self.assertEqual(self.client.delete(draft_delete_url).status_code, 204)
        self.assertEqual(self.client.delete(submitted_delete_url).status_code, 403)

        for user in (self.evaluator, self.admin):
            self.authenticate_as(user)
            self.assertEqual(self.client.delete(submitted_delete_url).status_code, 403)

    def test_evaluator_can_read_submitted_evidence_but_admin_cannot_reprocess(self):
        reprocess_url = reverse('document-reprocess', args=[self.submitted_document.id])
        draft_preview_url = reverse('preview-document', args=[self.draft_document.id])
        submitted_preview_url = reverse('preview-document', args=[self.submitted_document.id])

        self.authenticate_as(self.evaluator)
        self.assertEqual(
            self.client.get(reverse('document-detail', args=[self.submitted_document.id])).status_code,
            200,
        )
        self.assertEqual(
            self.client.get(reverse('document-detail', args=[self.draft_document.id])).status_code,
            404,
        )
        self.assertEqual(self.client.get(draft_preview_url).status_code, 403)
        self.assertEqual(self.client.get(submitted_preview_url).status_code, 404)

        self.authenticate_as(self.other_applicant)
        self.assertEqual(self.client.get(submitted_preview_url).status_code, 403)

        self.authenticate_as(self.admin)
        self.assertEqual(self.client.post(reprocess_url, {}, format='json').status_code, 403)
        self.assertEqual(self.client.get(draft_preview_url).status_code, 404)

    def test_work_experience_write_is_applicant_draft_only(self):
        url = reverse('add-work-experience')
        payload = {
            'application_id': str(self.draft_application.id),
            'company_name': 'Example Co.',
            'job_title': 'Developer',
            'years': 2,
            'job_description': 'Software development',
        }

        self.authenticate_as(self.applicant)
        self.assertEqual(self.client.post(url, payload, format='json').status_code, 201)

        submitted_payload = {**payload, 'application_id': str(self.submitted_application.id)}
        self.assertEqual(self.client.post(url, submitted_payload, format='json').status_code, 403)

        for user in (self.evaluator, self.admin):
            self.authenticate_as(user)
            self.assertEqual(self.client.post(url, payload, format='json').status_code, 403)

    def test_only_evaluator_can_change_subject_match_decisions(self):
        curriculum_subject = CurriculumSubject.objects.create(
            program=self.program,
            code='COURSE1',
            title='Test Course',
            description='',
            units=3,
            year=1,
            semester=1,
        )
        tor_subject = TORSubject.objects.create(
            application=self.submitted_application,
            code='PREV1',
            title='Prior Course',
            grade='A',
            units=3,
        )
        match = SubjectMatch.objects.create(
            application=self.submitted_application,
            tor_subject=tor_subject,
            curriculum_subject=curriculum_subject,
            source='tor',
            confidence=90,
            status='pending',
        )
        url = reverse('subject-match-approve', args=[match.id])

        self.authenticate_as(self.admin)
        self.assertEqual(self.client.post(url, {}, format='json').status_code, 403)

        self.authenticate_as(self.evaluator)
        self.assertEqual(self.client.post(url, {}, format='json').status_code, 200)
        match.refresh_from_db()
        self.assertEqual(match.status, 'approved')

    def test_only_admin_can_upload_curriculum(self):
        url = reverse('upload-curriculum')

        self.authenticate_as(self.evaluator)
        self.assertEqual(self.client.post(url, {}, format='json').status_code, 403)

        self.authenticate_as(self.applicant)
        self.assertEqual(self.client.post(url, {}, format='json').status_code, 403)

        self.authenticate_as(self.admin)
        self.assertEqual(self.client.post(url, {}, format='json').status_code, 400)
