import base64
from datetime import date
from decimal import Decimal
from unittest.mock import patch

import numpy as np
from django.core.files.storage import default_storage
from django.db import IntegrityError, transaction
from django.test import SimpleTestCase, TestCase, override_settings
from django.utils import timezone
from rest_framework.test import APIRequestFactory, force_authenticate

from .certificate_valuation import (
    RubricConfigurationError,
    calculate_certificate_value,
)
from .certificate_subject_matcher import (
    CertificateMatcherUnavailable,
    rank_certificate_subjects,
)
from .models import (
    ApplicantDocument,
    Application,
    CertificateValuation,
    CurriculumSubject,
    Program,
    SubjectMatch,
    TORSubject,
    User,
)
from .upload_views import upload_document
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
