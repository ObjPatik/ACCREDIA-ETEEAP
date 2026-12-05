import io
from unittest.mock import patch

from django.core import signing
from django.test import TestCase
from django.urls import reverse
from rest_framework.test import APIClient

from .models import ApplicantDocument, Application, Program, SubjectMatch, User
from .secure_file_views import SIGNED_URL_SALT


class AdminAnalyticsTests(TestCase):
    """Tests for REQ-406 admin analytics."""

    def setUp(self):
        self.applicant = User.objects.create_user(
            email='analytics-applicant@example.com',
            password='TestPass123!',
            full_name='Analytics Applicant',
        )
        self.evaluator = User.objects.create_user(
            email='analytics-evaluator@example.com',
            password='TestPass123!',
            full_name='Analytics Evaluator',
            role='evaluator',
        )
        self.admin = User.objects.create_user(
            email='analytics-admin@example.com',
            password='TestPass123!',
            full_name='Analytics Admin',
            role='admin',
        )
        self.program = Program.objects.create(code='ANA', name='Analytics Program')
        self.application = Application.objects.create(
            applicant=self.applicant,
            program=self.program,
            status='submitted',
        )
        self.client = APIClient()

    def authenticate_as(self, user):
        self.client.force_authenticate(user=user)

    def test_applicant_and_evaluator_get_403(self):
        """Only admins may access analytics."""
        url = reverse('admin-analytics')

        self.authenticate_as(self.applicant)
        self.assertEqual(self.client.get(url).status_code, 403)

        self.authenticate_as(self.evaluator)
        self.assertEqual(self.client.get(url).status_code, 403)

    def test_admin_gets_expected_json_keys_with_no_data(self):
        """No-data analytics remains a valid JSON response."""
        self.authenticate_as(self.admin)
        response = self.client.get(reverse('admin-analytics'))

        self.assertEqual(response.status_code, 200)
        self.assertIn('total_certificates_valued', response.data)
        self.assertIn('average_cvs', response.data)
        self.assertIn('cvs_distribution', response.data)
        self.assertIn('issuer_verification', response.data)
        self.assertIn('credit_overrides', response.data)
        self.assertEqual(response.data['total_certificates_valued'], 0)
        self.assertEqual(
            response.data['credit_overrides']['override_rate_percent'],
            0,
        )

    def test_override_rate_is_25_percent_for_four_decided_matches(self):
        """One overridden and three approved matches equals 25 percent."""
        for status in ('approved', 'approved', 'approved', 'overridden'):
            SubjectMatch.objects.create(
                application=self.application,
                status=status,
            )

        self.authenticate_as(self.admin)
        response = self.client.get(reverse('admin-analytics'))

        self.assertEqual(response.status_code, 200)
        overrides = response.data['credit_overrides']
        self.assertEqual(overrides['override_rate_percent'], 25.0)
        self.assertEqual(overrides['overridden_matches'], 1)


class SignedDocumentUrlTests(TestCase):
    """Tests for REQ-405 signed document URLs."""

    def setUp(self):
        self.owner = User.objects.create_user(
            email='document-owner@example.com',
            password='TestPass123!',
            full_name='Document Owner',
        )
        self.other_applicant = User.objects.create_user(
            email='document-other@example.com',
            password='TestPass123!',
            full_name='Other Applicant',
        )
        self.evaluator = User.objects.create_user(
            email='document-evaluator@example.com',
            password='TestPass123!',
            full_name='Document Evaluator',
            role='evaluator',
        )
        self.program = Program.objects.create(code='DOC', name='Document Program')
        self.draft_application = Application.objects.create(
            applicant=self.owner,
            program=self.program,
            status='draft',
        )
        self.submitted_application = Application.objects.create(
            applicant=self.owner,
            program=self.program,
            status='submitted',
        )
        self.draft_document = self.create_document(
            self.draft_application,
            'draft.pdf',
        )
        self.submitted_document = self.create_document(
            self.submitted_application,
            'submitted.pdf',
        )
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

    def test_owner_applicant_gets_signed_url(self):
        """The owner receives a 300-second signed URL."""
        self.authenticate_as(self.owner)
        response = self.client.get(reverse(
            'signed-document-url',
            kwargs={'document_id': self.submitted_document.id},
        ))

        self.assertEqual(response.status_code, 200)
        self.assertIn('url', response.data)
        self.assertEqual(response.data['expires_in_seconds'], 300)

    def test_different_applicant_gets_403(self):
        """A document owner restriction rejects another applicant."""
        self.authenticate_as(self.other_applicant)
        response = self.client.get(reverse(
            'signed-document-url',
            kwargs={'document_id': self.submitted_document.id},
        ))

        self.assertEqual(response.status_code, 403)

    def test_draft_document_access_rules(self):
        """Draft access is denied across applicant and evaluator mismatches."""
        self.authenticate_as(self.other_applicant)
        other_applicant_response = self.client.get(reverse(
            'signed-document-url',
            kwargs={'document_id': self.draft_document.id},
        ))
        self.assertEqual(other_applicant_response.status_code, 403)

        self.authenticate_as(self.evaluator)
        draft_response = self.client.get(reverse(
            'signed-document-url',
            kwargs={'document_id': self.draft_document.id},
        ))
        submitted_response = self.client.get(reverse(
            'signed-document-url',
            kwargs={'document_id': self.submitted_document.id},
        ))
        self.assertEqual(draft_response.status_code, 403)
        self.assertEqual(submitted_response.status_code, 200)

    def test_garbage_token_returns_403(self):
        """Malformed signed URLs are rejected."""
        response = self.client.get(reverse(
            'signed-document',
            kwargs={'token': 'garbage-token'},
        ))

        self.assertEqual(response.status_code, 403)

    def test_expired_token_returns_403(self):
        """Expired signed URLs are rejected."""
        token = signing.dumps(
            {'doc': str(self.submitted_document.id), 'user': str(self.owner.id)},
            salt=SIGNED_URL_SALT,
        )
        with patch('core.secure_file_views.SIGNED_URL_MAX_AGE_SECONDS', -1):
            response = self.client.get(reverse(
                'signed-document',
                kwargs={'token': token},
            ))

        self.assertEqual(response.status_code, 403)

    def test_valid_token_streams_file_with_200(self):
        """A valid authorized token streams the document."""
        token = signing.dumps(
            {'doc': str(self.submitted_document.id), 'user': str(self.owner.id)},
            salt=SIGNED_URL_SALT,
        )
        with patch('core.secure_file_views.default_storage') as storage:
            storage.exists.return_value = True
            storage.open.return_value = io.BytesIO(b'test')
            response = self.client.get(reverse(
                'signed-document',
                kwargs={'token': token},
            ))

        self.assertEqual(response.status_code, 200)

    def test_valid_token_for_unallowed_user_returns_403(self):
        """The signed payload user must still have document access."""
        token = signing.dumps(
            {
                'doc': str(self.submitted_document.id),
                'user': str(self.other_applicant.id),
            },
            salt=SIGNED_URL_SALT,
        )
        response = self.client.get(reverse(
            'signed-document',
            kwargs={'token': token},
        ))

        self.assertEqual(response.status_code, 403)
