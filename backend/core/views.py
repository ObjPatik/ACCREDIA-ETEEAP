from rest_framework import viewsets, status, permissions
from rest_framework.decorators import api_view, permission_classes, action
from rest_framework.response import Response
from rest_framework.permissions import AllowAny, IsAuthenticated
from rest_framework_simplejwt.tokens import RefreshToken
from asgiref.sync import async_to_sync
from django.conf import settings
from django.db import IntegrityError, transaction
from django.utils import timezone
from google.oauth2 import id_token
from google.auth.transport import requests as google_requests
import logging
import os
import base64
import json
import uuid
from dotenv import load_dotenv

from .models import (
    User, Program, CurriculumSubject, Application,
    TORDocument, TORSubject, SubjectMatch, Prediction,
    Report, ChatConversation, ChatMessage,
    WorkExperience, ApplicantDocument, CertificateValuation
)
from .serializers import (
    UserSerializer, RegisterSerializer, LoginSerializer,
    ProgramSerializer, CurriculumSubjectSerializer,
    ApplicationSerializer, TORDocumentSerializer,
    TORSubjectSerializer, SubjectMatchSerializer,
    PredictionSerializer, ReportSerializer,
    ChatConversationSerializer, ChatMessageSerializer,
    WorkExperienceSerializer, ApplicantDocumentSerializer,
    CertificateValuationInputSerializer
)
from .gemini_service import gemini_service
from .certificate_valuation import (
    RubricConfigurationError,
    calculate_certificate_value,
)
from .certificate_subject_matcher import (
    CertificateMatcherConfigurationError,
    CertificateMatcherUnavailable,
    rank_certificate_subjects,
)

load_dotenv()

logger = logging.getLogger(__name__)

CREDITED_STATUSES = ('approved', 'overridden')
CERTIFICATE_CREDIT_MINIMUM_HOURS = 54


def _credit_conflict(application, curriculum_subject, source, evidence, exclude_match_id=None):
    credits = SubjectMatch.objects.filter(
        application=application,
        curriculum_subject=curriculum_subject,
        status__in=CREDITED_STATUSES,
    )
    if exclude_match_id:
        credits = credits.exclude(id=exclude_match_id)
    existing_credit = credits.select_related(
        'tor_subject', 'work_experience', 'certificate_valuation__document'
    ).first()
    if existing_credit:
        return (
            f'{curriculum_subject.code} is already credited from '
            f'{existing_credit.get_source_display()}.'
        )

    if source == 'tor':
        duplicate = SubjectMatch.objects.filter(
            application=application,
            tor_subject=evidence,
            status__in=CREDITED_STATUSES,
        )
    elif source == 'certification':
        duplicate = SubjectMatch.objects.filter(
            application=application,
            certificate_valuation=evidence,
            status__in=CREDITED_STATUSES,
        )
    else:
        duplicate = SubjectMatch.objects.none()
    if exclude_match_id:
        duplicate = duplicate.exclude(id=exclude_match_id)
    existing_evidence_credit = duplicate.select_related('curriculum_subject').first()
    if existing_evidence_credit:
        assigned_code = (
            existing_evidence_credit.curriculum_subject.code
            if existing_evidence_credit.curriculum_subject_id else 'another course'
        )
        return (
            f'This {source.replace("_", " ")} evidence already credits '
            f'{assigned_code}; one evidence item can credit only one course.'
        )
    return None


def _validate_credit_candidate(
    application,
    curriculum_subject,
    source,
    tor_subject=None,
    work_experience=None,
    certificate_valuation=None,
):
    if curriculum_subject.program_id != application.program_id:
        return 'The selected course is not part of this application program curriculum.'
    if source == 'tor':
        if not tor_subject or tor_subject.application_id != application.id:
            return 'Select a transcript subject belonging to this application.'
        tor_units = float(tor_subject.units or 0)
        curriculum_units = float(curriculum_subject.units or 0)
        if tor_units < curriculum_units:
            return (
                f'Insufficient units: TOR subject "{tor_subject.code}" has {tor_units:g} '
                f'unit(s), while "{curriculum_subject.code}" requires {curriculum_units:g}.'
            )
    elif source == 'work_experience':
        if not work_experience or work_experience.application_id != application.id:
            return 'Select work experience belonging to this application.'
    elif source == 'certification':
        if (
            not certificate_valuation
            or certificate_valuation.document.application_id != application.id
            or certificate_valuation.document.document_type != 'certificate'
        ):
            return 'Select a verified certificate valuation belonging to this application.'
        if certificate_valuation.contact_hours < CERTIFICATE_CREDIT_MINIMUM_HOURS:
            return (
                f'Certificate credit requires at least {CERTIFICATE_CREDIT_MINIMUM_HOURS} '
                'verified contact hours.'
            )
    else:
        return 'Unsupported credit evidence source.'
    return None


def _remove_pending_credit_conflicts(match):
    pending = SubjectMatch.objects.filter(
        application=match.application,
        status='pending',
    ).exclude(id=match.id)
    if match.curriculum_subject_id:
        pending.filter(curriculum_subject_id=match.curriculum_subject_id).delete()
    if match.tor_subject_id:
        pending.filter(tor_subject_id=match.tor_subject_id).delete()
    if match.certificate_valuation_id:
        pending.filter(certificate_valuation_id=match.certificate_valuation_id).delete()

IT_KEYWORDS = {
    'it', 'information technology', 'software', 'developer', 'programmer',
    'web', 'database', 'network', 'systems', 'system admin', 'devops',
    'qa', 'test automation', 'cybersecurity', 'cloud', 'data analyst',
    'ui', 'ux', 'frontend', 'backend', 'full stack', 'technical support'
}


def _is_it_related_work_data(job_title, job_description):
    return _is_it_related_text(f"{job_title or ''} {job_description or ''}")


def _get_work_experience_evidence(application):
    work_experiences = list(WorkExperience.objects.filter(application=application).values(
        'job_title', 'years', 'job_description'
    ))

    job_description_docs = ApplicantDocument.objects.filter(
        application=application,
        document_type='job_description',
        ocr_status='completed'
    )

    for doc in job_description_docs:
        parsed_data = {}
        for raw_value in [doc.ocr_raw, doc.extracted_text]:
            if not raw_value:
                continue
            try:
                parsed_data = json.loads(raw_value)
            except json.JSONDecodeError:
                continue
            if isinstance(parsed_data, dict):
                break
            parsed_data = {}

        if isinstance(parsed_data, dict) and parsed_data.get('job_title'):
            years_value = parsed_data.get('years', 0) or 0
            try:
                years_value = float(years_value)
            except (TypeError, ValueError):
                years_value = 0

            work_experiences.append({
                'job_title': parsed_data.get('job_title', ''),
                'years': years_value,
                'job_description': parsed_data.get('job_description', ''),
            })

    return work_experiences


def _is_it_related_text(text):
    normalized = (text or '').lower()
    return any(keyword in normalized for keyword in IT_KEYWORDS)


def _tor_meets_bsit_two_year_requirement(application):
    tor_subjects = TORSubject.objects.filter(application=application)
    if not tor_subjects.exists():
        return False, 'TOR analysis not found. Please upload a readable TOR first.'

    total_units = sum(max(subject.units or 0, 0) for subject in tor_subjects)
    it_related_subjects = 0

    for subject in tor_subjects:
        subject_text = f"{subject.code} {subject.title}"
        if _is_it_related_text(subject_text):
            it_related_subjects += 1

    # 2 academic years is typically around 60 units; require a minimum IT density as well.
    if total_units < 60:
        return False, f'TOR has only {total_units} units. At least 60 units (2 years) is required for BSIT ETEEAP.'

    if it_related_subjects < 8:
        return False, (
            'TOR does not show enough BSIT-related coursework '
            f'({it_related_subjects} IT-related subjects found, minimum is 8).'
        )

    return True, ''


def _work_experience_is_it_related(application):
    work_experiences = _get_work_experience_evidence(application)
    if not work_experiences:
        return False, 'At least one IT-related work experience is required before submission.'

    if not any(_is_it_related_work_data(exp.get('job_title'), exp.get('job_description')) for exp in work_experiences):
        return False, 'Work experience is not clearly IT-related.'

    return True, ''


def _ai_supports_bsit_fit(application):
    work_experiences = _get_work_experience_evidence(application)
    if not work_experiences:
        return False, 'At least one work experience entry is required.'

    recommendation = async_to_sync(gemini_service.recommend_program)(work_experiences)
    recommended_program = str(recommendation.get('program', '')).strip().upper()
    reasoning = str(recommendation.get('reasoning', '')).strip()

    # If AI service is unavailable and returns fallback, rely on deterministic checks only.
    fallback_markers = {'local fallback recommendation', 'default recommendation'}
    if reasoning.lower() in fallback_markers:
        return True, ''

    if recommended_program and recommended_program != 'BSIT':
        reason = reasoning or f'AI recommended {recommended_program} instead of BSIT.'
        return False, f'Work role is not aligned to BSIT. {reason}'

    return True, ''


def _collect_bsit_prequalification_failures(application):
    failures = []

    is_tor_eligible, tor_message = _tor_meets_bsit_two_year_requirement(application)
    if not is_tor_eligible and tor_message:
        failures.append(tor_message)

    is_work_eligible, work_message = _work_experience_is_it_related(application)
    if not is_work_eligible and work_message:
        failures.append(work_message)

    # Run AI fit check only if basic work requirement passed.
    if is_work_eligible:
        ai_fit_ok, ai_message = _ai_supports_bsit_fit(application)
        if not ai_fit_ok and ai_message:
            failures.append(ai_message)

    return failures

@api_view(['POST'])
@permission_classes([AllowAny])
def register(request):
    serializer = RegisterSerializer(data=request.data)
    if serializer.is_valid():
        user = serializer.save()
        refresh = RefreshToken.for_user(user)
        return Response({
            'user': UserSerializer(user).data,
            'access': str(refresh.access_token),
            'refresh': str(refresh)
        }, status=status.HTTP_201_CREATED)
    return Response(serializer.errors, status=status.HTTP_400_BAD_REQUEST)

@api_view(['POST'])
@permission_classes([AllowAny])
def login(request):
    serializer = LoginSerializer(data=request.data)
    if serializer.is_valid():
        user = serializer.validated_data['user']
        refresh = RefreshToken.for_user(user)
        return Response({
            'user': UserSerializer(user).data,
            'access': str(refresh.access_token),
            'refresh': str(refresh)
        })
    return Response(serializer.errors, status=status.HTTP_400_BAD_REQUEST)

@api_view(['POST'])
@permission_classes([AllowAny])
def google_auth(request):
    # REMINDER: DO NOT HARDCODE THE URL, OR ADD ANY FALLBACKS OR REDIRECT URLS, THIS BREAKS THE AUTH
    token = request.data.get('token')
    if not token:
        return Response({'error': 'Token required'}, status=status.HTTP_400_BAD_REQUEST)
    
    try:
        idinfo = id_token.verify_oauth2_token(
            token, 
            google_requests.Request(), 
            settings.GOOGLE_CLIENT_ID
        )
        
        email = idinfo['email']
        google_id = idinfo['sub']
        full_name = idinfo.get('name', email.split('@')[0])
        
        user, created = User.objects.get_or_create(
            email=email,
            defaults={
                'full_name': full_name,
                'google_id': google_id,
                'role': 'applicant'
            }
        )
        
        if not user.google_id:
            user.google_id = google_id
            user.save()
        
        refresh = RefreshToken.for_user(user)
        return Response({
            'user': UserSerializer(user).data,
            'access': str(refresh.access_token),
            'refresh': str(refresh)
        })
    
    except ValueError as e:
        return Response({'error': str(e)}, status=status.HTTP_400_BAD_REQUEST)

@api_view(['GET', 'PATCH', 'PUT'])
@permission_classes([IsAuthenticated])
def me(request):
    if request.method in ['PATCH', 'PUT']:
        full_name = request.data.get('full_name')
        if not full_name or not str(full_name).strip():
            return Response({'error': 'Full name is required.'}, status=status.HTTP_400_BAD_REQUEST)
        user = request.user
        user.full_name = str(full_name).strip()
        user.save()
        return Response(UserSerializer(user).data)
    return Response(UserSerializer(request.user).data)

@api_view(['POST'])
@permission_classes([IsAuthenticated])
def change_password(request):
    user = request.user
    current_password = request.data.get('current_password')
    new_password = request.data.get('new_password')
    confirm_password = request.data.get('confirm_password')

    if not new_password:
        return Response({'error': 'New password is required.'}, status=status.HTTP_400_BAD_REQUEST)
    
    if len(str(new_password)) < 8:
        return Response({'error': 'New password must be at least 8 characters long.'}, status=status.HTTP_400_BAD_REQUEST)

    if confirm_password and new_password != confirm_password:
        return Response({'error': 'New password and confirmation do not match.'}, status=status.HTTP_400_BAD_REQUEST)

    # If user has a usable password, check current_password
    if user.has_usable_password():
        if not current_password:
            return Response({'error': 'Current password is required.'}, status=status.HTTP_400_BAD_REQUEST)
        if not user.check_password(current_password):
            return Response({'error': 'Current password is incorrect.'}, status=status.HTTP_400_BAD_REQUEST)

    user.set_password(new_password)
    user.save()

    refresh = RefreshToken.for_user(user)
    return Response({
        'message': 'Password updated successfully.',
        'access': str(refresh.access_token),
        'refresh': str(refresh),
        'user': UserSerializer(user).data
    })

class ProgramViewSet(viewsets.ReadOnlyModelViewSet):
    queryset = Program.objects.all()
    serializer_class = ProgramSerializer
    permission_classes = [AllowAny]

class CurriculumSubjectViewSet(viewsets.ReadOnlyModelViewSet):
    serializer_class = CurriculumSubjectSerializer
    permission_classes = [AllowAny]
    
    def get_queryset(self):
        queryset = CurriculumSubject.objects.all().order_by('year', 'semester', 'code')
        program_id = self.request.query_params.get('program_id')
        if program_id:
            queryset = queryset.filter(program_id=program_id)
        return queryset

class ApplicationViewSet(viewsets.ModelViewSet):
    serializer_class = ApplicationSerializer
    permission_classes = [IsAuthenticated]
    
    def get_queryset(self):
        user = self.request.user
        program_id = self.request.query_params.get('program_id')
        if user.role == 'admin':
            qs = Application.objects.all().order_by('-created_at')
            if program_id:
                qs = qs.filter(program_id=program_id)
            return qs
        elif user.role == 'evaluator':
            qs = Application.objects.exclude(status='draft').order_by('-created_at')
            if program_id:
                qs = qs.filter(program_id=program_id)
            return qs
        else:
            qs = Application.objects.filter(applicant=user).order_by('-created_at')
            if program_id:
                qs = qs.filter(program_id=program_id)
            return qs
    
    def create(self, request):
        program_id = request.data.get('program_id')
        if not program_id:
            # Auto-assign BSIT as default
            program = Program.objects.filter(code='BSIT').first()
            if not program:
                return Response({'error': 'No program available'}, status=status.HTTP_400_BAD_REQUEST)
            program_id = str(program.id)
        
        application = Application.objects.create(
            applicant=request.user,
            program_id=program_id,
            status='draft',
            phone=request.data.get('phone', ''),
            address=request.data.get('address', ''),
            birth_date=request.data.get('birth_date') or None,
        )
        return Response(ApplicationSerializer(application).data, status=status.HTTP_201_CREATED)
    
    @action(detail=True, methods=['post'])
    def submit(self, request, pk=None):
        application = self.get_object()
        if application.applicant != request.user:
            return Response({'error': 'Not authorized'}, status=status.HTTP_403_FORBIDDEN)
        
        # TOR requirement removed: applicants may submit without uploading a TOR.

        # Prequalification gate removed: allow applicants to submit regardless of BSIT checks.
        
        application.status = 'submitted'
        application.save()
        return Response(ApplicationSerializer(application).data)
    
    @action(detail=True, methods=['post'])
    def finalize(self, request, pk=None):
        application = self.get_object()
        if request.user.role not in ['evaluator', 'admin']:
            return Response({'error': 'Not authorized'}, status=status.HTTP_403_FORBIDDEN)
        
        application.status = 'finalized'
        application.finalized_at = timezone.now()
        note = ''
        if isinstance(request.data, dict):
            note = request.data.get('evaluator_note', '')
        elif isinstance(request.data, str):
            note = request.data
        application.evaluator_note = note
        application.save()
        return Response(ApplicationSerializer(application).data)

    @action(detail=True, methods=['post'])
    def reopen(self, request, pk=None):
        application = self.get_object()
        # Only evaluators or admins can reopen a finalized application
        if request.user.role not in ['evaluator', 'admin']:
            return Response({'error': 'Not authorized'}, status=status.HTTP_403_FORBIDDEN)

        # Reset previous review decisions so the evaluator can review the application again
        # like a fresh under-review case and approve or reject matches manually.
        SubjectMatch.objects.filter(application=application).update(
            status='pending',
            evaluator_note='',
            flagged_by_applicant=False,
            applicant_note=''
        )

        application.status = 'under_review'
        application.finalized_at = None
        application.evaluator_note = ''
        application.save()
        return Response(ApplicationSerializer(application).data)
    
    @action(detail=True, methods=['post'])
    def reject(self, request, pk=None):
        application = self.get_object()
        if request.user.role not in ['evaluator', 'admin']:
            return Response({'error': 'Not authorized'}, status=status.HTTP_403_FORBIDDEN)
        
        application.status = 'rejected'
        note = ''
        if isinstance(request.data, dict):
            note = request.data.get('evaluator_note', '')
        elif isinstance(request.data, str):
            note = request.data
        application.evaluator_note = note
        application.save()
        return Response(ApplicationSerializer(application).data)

    @action(detail=True, methods=['get'])
    def summary(self, request, pk=None):
        """Generate a short applicant summary for Department Chair based on work experience and uploaded job docs."""
        application = self.get_object()
        if request.user.role not in ['evaluator', 'admin']:
            return Response({'error': 'Not authorized'}, status=status.HTTP_403_FORBIDDEN)

        work_experiences = list(
            WorkExperience.objects.filter(application=application).values(
                'job_title', 'years', 'job_description'
            )
        )

        job_docs = []
        docs = ApplicantDocument.objects.filter(
            application=application,
            document_type='job_description',
            ocr_status='completed'
        )
        for d in docs:
            text = d.extracted_text or d.ocr_raw or ''
            try:
                parsed = json.loads(text)
                if isinstance(parsed, dict):
                    job_docs.append(parsed.get('job_description', '') or json.dumps(parsed))
                elif isinstance(parsed, list):
                    job_docs.append(' '.join(str(x) for x in parsed)[:500])
                else:
                    job_docs.append(str(parsed)[:500])
            except Exception:
                job_docs.append(str(text)[:500])

        payload = {'work_experiences': work_experiences, 'job_docs': job_docs}

        try:
            summary = async_to_sync(gemini_service.summarize_applicant)(payload)
            return Response(summary)
        except Exception as e:
            return Response({'error': str(e)}, status=status.HTTP_500_INTERNAL_SERVER_ERROR)

class WorkExperienceViewSet(viewsets.ModelViewSet):
    serializer_class = WorkExperienceSerializer
    permission_classes = [IsAuthenticated]
    
    def get_queryset(self):
        user = self.request.user
        application_id = self.request.query_params.get('application_id')
        
        if user.role in ['evaluator', 'admin']:
            queryset = WorkExperience.objects.all()
        else:
            queryset = WorkExperience.objects.filter(application__applicant=user)
        
        if application_id:
            queryset = queryset.filter(application_id=application_id)
        
        return queryset

class TORDocumentViewSet(viewsets.ModelViewSet):
    serializer_class = TORDocumentSerializer
    permission_classes = [IsAuthenticated]
    
    def get_queryset(self):
        user = self.request.user
        if user.role in ['evaluator', 'admin']:
            return TORDocument.objects.all()
        return TORDocument.objects.filter(application__applicant=user)

class ApplicantDocumentViewSet(viewsets.ModelViewSet):
    serializer_class = ApplicantDocumentSerializer
    permission_classes = [IsAuthenticated]
    
    def get_queryset(self):
        user = self.request.user
        application_id = self.request.query_params.get('application_id')
        
        if user.role in ['evaluator', 'admin']:
            queryset = ApplicantDocument.objects.all()
        else:
            queryset = ApplicantDocument.objects.filter(application__applicant=user)
        
        if application_id:
            queryset = queryset.filter(application_id=application_id)
        
        return queryset

    @action(detail=True, methods=['post'], url_path='value-certificate')
    def value_certificate(self, request, pk=None):
        if request.user.role not in ['evaluator', 'admin']:
            return Response({'error': 'Only evaluators and administrators can verify certificate metadata.'},
                            status=status.HTTP_403_FORBIDDEN)

        document = self.get_object()
        if document.document_type != 'certificate':
            return Response(
                {'error': 'Valuation is only available for certificate documents.'},
                status=status.HTTP_400_BAD_REQUEST,
            )

        input_serializer = CertificateValuationInputSerializer(data=request.data)
        if not input_serializer.is_valid():
            return Response(input_serializer.errors, status=status.HTTP_400_BAD_REQUEST)

        metadata = input_serializer.validated_data
        metadata.pop('confirm_verified')
        try:
            valuation_data = calculate_certificate_value(metadata)
        except RubricConfigurationError as exc:
            logger.exception('Certificate valuation rubric configuration error')
            return Response(
                {'error': f'Certificate valuation rubric configuration is invalid: {exc}'},
                status=status.HTTP_500_INTERNAL_SERVER_ERROR,
            )
        except ValueError as exc:
            return Response({'error': str(exc)}, status=status.HTTP_400_BAD_REQUEST)

        with transaction.atomic():
            Application.objects.select_for_update().get(id=document.application_id)
            existing_valuation = CertificateValuation.objects.select_for_update().filter(
                document=document
            ).first()
            if (
                metadata['contact_hours'] < CERTIFICATE_CREDIT_MINIMUM_HOURS
                and existing_valuation
                and existing_valuation.subject_matches.filter(status__in=CREDITED_STATUSES).exists()
            ):
                return Response(
                    {'error': 'Contact hours cannot be lowered below 54 while this certificate credits a BSIT course.'},
                    status=status.HTTP_409_CONFLICT,
                )
            matching_input_changed = bool(
                existing_valuation
                and (
                    existing_valuation.certificate_title != metadata['certificate_title']
                    or existing_valuation.competency_descriptors != metadata['competency_descriptors']
                )
            )
            defaults = {
                **metadata,
                **valuation_data,
                'verified_by': request.user,
                'verified_at': timezone.now(),
            }
            if matching_input_changed:
                defaults.update({
                    'subject_recommendations': [],
                    'recommendation_model': '',
                    'recommendations_generated_at': None,
                })
            CertificateValuation.objects.update_or_create(
                document=document,
                defaults=defaults,
            )

        document.refresh_from_db()
        return Response(self.get_serializer(document).data, status=status.HTTP_200_OK)

    @action(detail=True, methods=['post'], url_path='match-certificate')
    def match_certificate(self, request, pk=None):
        if request.user.role not in ['evaluator', 'admin']:
            return Response(
                {'error': 'Only evaluators and administrators can match certificates to courses.'},
                status=status.HTTP_403_FORBIDDEN,
            )

        document = self.get_object()
        if document.document_type != 'certificate':
            return Response(
                {'error': 'Semantic subject matching is only available for certificate documents.'},
                status=status.HTTP_400_BAD_REQUEST,
            )
        if document.application.program.code != 'BSIT':
            return Response(
                {'error': 'Certificate matching is currently configured for the BSIT curriculum only.'},
                status=status.HTTP_400_BAD_REQUEST,
            )

        valuation = CertificateValuation.objects.filter(document=document).first()
        if not valuation:
            return Response(
                {'error': 'Verify and value this certificate before matching its competencies.'},
                status=status.HTTP_409_CONFLICT,
            )
        if len(valuation.competency_descriptors.strip()) < 12:
            return Response(
                {'error': 'Add verified competency descriptors before running semantic matching.'},
                status=status.HTTP_400_BAD_REQUEST,
            )
        matching_title = valuation.certificate_title
        matching_descriptors = valuation.competency_descriptors

        curriculum_subjects = list(
            CurriculumSubject.objects.filter(program=document.application.program).values(
                'id', 'code', 'title', 'description'
            )
        )
        if not curriculum_subjects:
            return Response(
                {'error': 'No BSIT curriculum courses are configured for matching.'},
                status=status.HTTP_409_CONFLICT,
            )
        configuration = getattr(settings, 'CERTIFICATE_SUBJECT_MATCHING', {})
        try:
            ranked_subjects = rank_certificate_subjects(
                valuation.competency_descriptors,
                curriculum_subjects,
                configuration=configuration,
                top_k=len(curriculum_subjects),
            )
        except CertificateMatcherConfigurationError as exc:
            logger.exception('Certificate subject matcher configuration error')
            return Response(
                {'error': f'Certificate subject matcher configuration is invalid: {exc}'},
                status=status.HTTP_500_INTERNAL_SERVER_ERROR,
            )
        except CertificateMatcherUnavailable:
            logger.exception('Sentence-BERT certificate subject matcher is unavailable')
            return Response(
                {'error': 'The Sentence-BERT model is unavailable. Check backend dependencies and model access, then retry.'},
                status=status.HTTP_503_SERVICE_UNAVAILABLE,
            )
        except ValueError as exc:
            return Response({'error': str(exc)}, status=status.HTTP_400_BAD_REQUEST)

        try:
            with transaction.atomic():
                Application.objects.select_for_update().get(id=document.application_id)
                valuation = CertificateValuation.objects.select_for_update().get(id=valuation.id)
                if (
                    valuation.certificate_title != matching_title
                    or valuation.competency_descriptors != matching_descriptors
                ):
                    return Response(
                        {'error': 'Certificate details changed during matching. Run the matcher again.'},
                        status=status.HTTP_409_CONFLICT,
                    )

                active_credits = list(
                    SubjectMatch.objects.filter(
                        application_id=document.application_id,
                        status__in=CREDITED_STATUSES,
                        curriculum_subject__isnull=False,
                    ).select_related('curriculum_subject')
                )
                credited_subject_ids = {
                    match.curriculum_subject_id for match in active_credits
                }
                available_subjects = [
                    subject for subject in ranked_subjects
                    if uuid.UUID(subject['curriculum_subject_id']) not in credited_subject_ids
                ][:int(configuration['top_k'])]
                for rank, subject in enumerate(available_subjects, start=1):
                    subject['rank'] = rank

                valuation.subject_recommendations = available_subjects
                valuation.recommendation_model = configuration['model']
                valuation.recommendations_generated_at = timezone.now()
                valuation.save(update_fields=[
                    'subject_recommendations',
                    'recommendation_model',
                    'recommendations_generated_at',
                    'updated_at',
                ])
                excluded_credited_subjects = [
                    {
                        'curriculum_code': match.curriculum_subject.code,
                        'curriculum_title': match.curriculum_subject.title,
                        'credited_from': match.get_source_display(),
                    }
                    for match in active_credits
                ]

        except IntegrityError:
            logger.exception('Failed to store certificate subject recommendations')
            return Response(
                {'error': 'Unable to save certificate subject recommendations. Retry the request.'},
                status=status.HTTP_500_INTERNAL_SERVER_ERROR,
            )

        document.refresh_from_db()
        return Response({
            **ApplicantDocumentSerializer(document).data,
            'excluded_credited_subjects': excluded_credited_subjects,
        })

    @action(detail=True, methods=['post'])
    def reprocess(self, request, pk=None):
        document = self.get_object()

        if document.application.applicant != request.user and request.user.role not in ['evaluator', 'admin']:
            return Response({'error': 'Not authorized'}, status=status.HTTP_403_FORBIDDEN)

        try:
            from .upload_views import process_tor_ocr_sync, process_job_description_ocr_sync

            file_bytes = None
            from django.core.files.storage import default_storage
            if not default_storage.exists(document.file_path):
                return Response({'error': 'File not found on disk'}, status=status.HTTP_404_NOT_FOUND)

            with default_storage.open(document.file_path, 'rb') as file_obj:
                file_bytes = file_obj.read()

            if document.document_type == 'tor':
                TORSubject.objects.filter(application=document.application).delete()

            import base64
            file_base64 = base64.b64encode(file_bytes).decode('utf-8')

            if document.document_type == 'tor':
                process_tor_ocr_sync(document.id, file_base64)
            elif document.document_type == 'job_description':
                process_job_description_ocr_sync(document.id, file_base64)
            else:
                return Response(
                    {'error': 'Reprocess is only available for TOR and Job Description documents.'},
                    status=status.HTTP_400_BAD_REQUEST,
                )

            document.refresh_from_db()
            return Response(ApplicantDocumentSerializer(document).data)
        except Exception as e:
            return Response({'error': str(e)}, status=status.HTTP_500_INTERNAL_SERVER_ERROR)

class SubjectMatchViewSet(viewsets.ModelViewSet):
    serializer_class = SubjectMatchSerializer
    permission_classes = [IsAuthenticated]
    
    def get_queryset(self):
        user = self.request.user
        application_id = self.request.query_params.get('application_id')
        
        if user.role in ['evaluator', 'admin']:
            queryset = SubjectMatch.objects.all()
        else:
            queryset = SubjectMatch.objects.filter(
                application__applicant=user,
                application__status='finalized'
            )
        
        if application_id:
            queryset = queryset.filter(application_id=application_id)
            if user.role not in ['evaluator', 'admin']:
                queryset = queryset.filter(application__status='finalized')
        
        return queryset.select_related(
            'tor_subject',
            'curriculum_subject',
            'work_experience',
            'certificate_valuation__document',
        )
    
    @action(detail=True, methods=['post'])
    def flag(self, request, pk=None):
        match = self.get_object()
        if match.application.applicant != request.user:
            return Response({'error': 'Not authorized'}, status=status.HTTP_403_FORBIDDEN)
        
        match.flagged_by_applicant = True
        match.applicant_note = request.data.get('note', '')
        match.save()
        return Response(SubjectMatchSerializer(match).data)

    @action(detail=True, methods=['get'])
    def summary(self, request, pk=None):
        """Generate a short applicant summary for Department Chair based on work experience and uploaded docs."""
        application = self.get_object()
        # Only evaluator or admin can fetch chair summary
        if request.user.role not in ['evaluator', 'admin']:
            return Response({'error': 'Not authorized'}, status=status.HTTP_403_FORBIDDEN)

        # Gather evidence
        work_experiences = list(WorkExperience.objects.filter(application=application).values('job_title', 'years', 'job_description'))
        job_docs = []
        docs = ApplicantDocument.objects.filter(application=application, document_type='job_description', ocr_status='completed')
        for d in docs:
            # prefer extracted_text then ocr_raw
            text = d.extracted_text or d.ocr_raw or ''
            # if it's JSON, try to parse and turn into summary
            try:
                parsed = json.loads(text)
                if isinstance(parsed, dict):
                    job_docs.append(parsed.get('job_description','') or json.dumps(parsed))
                elif isinstance(parsed, list):
                    job_docs.append(' '.join(str(x) for x in parsed)[:500])
                else:
                    job_docs.append(str(parsed)[:500])
            except Exception:
                job_docs.append(str(text)[:500])

        payload = {'work_experiences': work_experiences, 'job_docs': job_docs}

        try:
            summary = async_to_sync(gemini_service.summarize_applicant)(payload)
            return Response(summary)
        except Exception as e:
            return Response({'error': str(e)}, status=status.HTTP_500_INTERNAL_SERVER_ERROR)
    
    @action(detail=True, methods=['post'])
    def approve(self, request, pk=None):
        if request.user.role not in ['evaluator', 'admin']:
            return Response({'error': 'Not authorized'}, status=status.HTTP_403_FORBIDDEN)
        match = self.get_object()
        try:
            with transaction.atomic():
                application = Application.objects.select_for_update().get(id=match.application_id)
                match = SubjectMatch.objects.select_for_update().select_related(
                    'tor_subject',
                    'work_experience',
                    'certificate_valuation__document',
                    'curriculum_subject',
                ).get(id=match.id)
                if not match.curriculum_subject_id:
                    return Response(
                        {'error': 'A curriculum subject is required before credit can be approved.'},
                        status=status.HTTP_400_BAD_REQUEST,
                    )
                evidence = {
                    'tor': match.tor_subject,
                    'work_experience': match.work_experience,
                    'certification': match.certificate_valuation,
                }.get(match.source)
                validation_error = _validate_credit_candidate(
                    application,
                    match.curriculum_subject,
                    match.source,
                    tor_subject=match.tor_subject,
                    work_experience=match.work_experience,
                    certificate_valuation=match.certificate_valuation,
                )
                if validation_error:
                    return Response({'error': validation_error}, status=status.HTTP_400_BAD_REQUEST)
                conflict = _credit_conflict(
                    application,
                    match.curriculum_subject,
                    match.source,
                    evidence,
                    exclude_match_id=match.id,
                )
                if conflict:
                    return Response({'error': conflict}, status=status.HTTP_409_CONFLICT)

                match.status = 'approved'
                if request.data.get('note'):
                    match.evaluator_note = request.data.get('note')
                match.save()
                _remove_pending_credit_conflicts(match)
        except IntegrityError:
            return Response(
                {'error': 'This course or evidence was credited by another request. Refresh and review the current credits.'},
                status=status.HTTP_409_CONFLICT,
            )
        return Response(SubjectMatchSerializer(match).data)
    
    @action(detail=True, methods=['post'])
    def reject(self, request, pk=None):
        if request.user.role not in ['evaluator', 'admin']:
            return Response({'error': 'Not authorized'}, status=status.HTTP_403_FORBIDDEN)
        
        match = self.get_object()
        match.status = 'rejected'
        match.evaluator_note = request.data.get('note', '')
        match.save()
        return Response(SubjectMatchSerializer(match).data)

    @action(detail=False, methods=['post'], url_path='disregard-tor-subject')
    def disregard_tor_subject(self, request):
        """
        Disregard an unmatched TOR subject — creates a rejected SubjectMatch with
        no curriculum_subject. This moves the TOR subject out of the Unmatched list
        and into the Rejected Subjects summary on the Department Chair panel.
        """
        if request.user.role not in ['evaluator', 'admin']:
            return Response({'error': 'Not authorized'}, status=status.HTTP_403_FORBIDDEN)

        application_id = request.data.get('application_id')
        tor_subject_id = request.data.get('tor_subject_id')
        note = request.data.get('note', 'Disregarded — not applicable to any BSIT curriculum subject')

        if not application_id or not tor_subject_id:
            return Response(
                {'error': 'application_id and tor_subject_id are required'},
                status=status.HTTP_400_BAD_REQUEST
            )

        try:
            application = Application.objects.get(id=application_id)
        except Application.DoesNotExist:
            return Response({'error': 'Application not found'}, status=status.HTTP_404_NOT_FOUND)

        try:
            tor_subject = TORSubject.objects.get(id=tor_subject_id, application=application)
        except TORSubject.DoesNotExist:
            return Response({'error': 'TOR subject not found'}, status=status.HTTP_404_NOT_FOUND)

        # Remove any existing pending matches for this TOR subject
        SubjectMatch.objects.filter(
            application=application,
            tor_subject=tor_subject,
            status='pending'
        ).delete()

        # Create (or update) a rejected match with no curriculum subject
        existing = SubjectMatch.objects.filter(
            application=application,
            tor_subject=tor_subject,
            curriculum_subject=None,
        )
        if existing.exists():
            match = existing.first()
            match.source = 'tor'
            match.confidence = 0
            match.status = 'rejected'
            match.evaluator_note = note
            match.matching_reason = 'Disregarded by evaluator — not applicable to any BSIT curriculum subject'
            match.save()
            existing.exclude(id=match.id).delete()
            created = False
        else:
            match = SubjectMatch.objects.create(
                application=application,
                tor_subject=tor_subject,
                curriculum_subject=None,
                source='tor',
                confidence=0,
                status='rejected',
                evaluator_note=note,
                matching_reason='Disregarded by evaluator — not applicable to any BSIT curriculum subject'
            )
            created = True

        return Response(SubjectMatchSerializer(match).data, status=status.HTTP_201_CREATED if created else status.HTTP_200_OK)

    def create(self, request, *args, **kwargs):
        if request.user.role not in ['evaluator', 'admin']:
            return Response({'error': 'Not authorized'}, status=status.HTTP_403_FORBIDDEN)
        
        application_id = request.data.get('application_id')
        curriculum_subject_id = request.data.get('curriculum_subject_id')
        tor_subject_id = request.data.get('tor_subject_id')
        work_experience_id = request.data.get('work_experience_id')
        certificate_valuation_id = request.data.get('certificate_valuation_id')
        note = request.data.get('note', '')
        
        if not application_id or not curriculum_subject_id:
            return Response({'error': 'application_id and curriculum_subject_id are required'}, status=status.HTTP_400_BAD_REQUEST)
        try:
            application_id = uuid.UUID(str(application_id))
            curriculum_subject_id = uuid.UUID(str(curriculum_subject_id))
            tor_subject_id = uuid.UUID(str(tor_subject_id)) if tor_subject_id else None
            work_experience_id = uuid.UUID(str(work_experience_id)) if work_experience_id else None
            certificate_valuation_id = (
                uuid.UUID(str(certificate_valuation_id)) if certificate_valuation_id else None
            )
        except (TypeError, ValueError, AttributeError):
            return Response({'error': 'Application, course, and evidence IDs must be valid UUIDs.'},
                            status=status.HTTP_400_BAD_REQUEST)
        if sum(bool(value) for value in (
            tor_subject_id, work_experience_id, certificate_valuation_id
        )) != 1:
            return Response(
                {'error': 'Provide exactly one TOR subject, work experience, or certificate valuation.'},
                status=status.HTTP_400_BAD_REQUEST,
            )

        try:
            application = Application.objects.get(id=application_id)
        except (Application.DoesNotExist, ValueError):
            return Response({'error': 'Application not found'}, status=status.HTTP_404_NOT_FOUND)

        curriculum_subject = CurriculumSubject.objects.filter(
            id=curriculum_subject_id,
            program_id=application.program_id,
        ).first()
        if not curriculum_subject:
            return Response(
                {'error': 'Curriculum subject not found for this application program.'},
                status=status.HTTP_404_NOT_FOUND,
            )

        source = 'tor'
        tor_subject = None
        work_experience = None
        certificate_valuation = None
        if tor_subject_id:
            source = 'tor'
            tor_subject = TORSubject.objects.filter(
                id=tor_subject_id,
                application=application,
            ).first()
            evidence = tor_subject
        elif work_experience_id:
            source = 'work_experience'
            work_experience = WorkExperience.objects.filter(
                id=work_experience_id,
                application=application,
            ).first()
            evidence = work_experience
        else:
            source = 'certification'
            certificate_valuation = CertificateValuation.objects.filter(
                id=certificate_valuation_id,
                document__application=application,
                document__document_type='certificate',
            ).select_related('document').first()
            evidence = certificate_valuation

        validation_error = _validate_credit_candidate(
            application,
            curriculum_subject,
            source,
            tor_subject=tor_subject,
            work_experience=work_experience,
            certificate_valuation=certificate_valuation,
        )
        if validation_error:
            return Response({'error': validation_error}, status=status.HTTP_400_BAD_REQUEST)

        try:
            with transaction.atomic():
                Application.objects.select_for_update().get(id=application.id)
                existing_credit = SubjectMatch.objects.filter(
                    application=application,
                    curriculum_subject=curriculum_subject,
                    status__in=CREDITED_STATUSES,
                ).first()
                if existing_credit:
                    same_evidence = (
                        existing_credit.source == source
                        and existing_credit.tor_subject_id == getattr(tor_subject, 'id', None)
                        and existing_credit.work_experience_id == getattr(work_experience, 'id', None)
                        and existing_credit.certificate_valuation_id == getattr(certificate_valuation, 'id', None)
                    )
                    if same_evidence:
                        return Response(SubjectMatchSerializer(existing_credit).data)
                    return Response(
                        {'error': f'{curriculum_subject.code} is already credited from {existing_credit.get_source_display()}.'},
                        status=status.HTTP_409_CONFLICT,
                    )

                conflict = _credit_conflict(application, curriculum_subject, source, evidence)
                if conflict:
                    return Response({'error': conflict}, status=status.HTTP_409_CONFLICT)

                match = SubjectMatch.objects.filter(
                    application=application,
                    curriculum_subject=curriculum_subject,
                    status='pending',
                    source=source,
                    tor_subject=tor_subject,
                    work_experience=work_experience,
                    certificate_valuation=certificate_valuation,
                ).first()
                if match:
                    match.status = 'approved'
                    match.confidence = 100.0
                    match.evaluator_note = note or 'Manually matched and approved by evaluator'
                else:
                    match = SubjectMatch(
                        application=application,
                        curriculum_subject=curriculum_subject,
                        tor_subject=tor_subject,
                        work_experience=work_experience,
                        certificate_valuation=certificate_valuation,
                        source=source,
                        confidence=100.0,
                        status='approved',
                        evaluator_note=note or 'Manually matched and approved by evaluator',
                    )
                match.save()
                _remove_pending_credit_conflicts(match)
        except IntegrityError:
            return Response(
                {'error': 'This course or evidence was credited by another request. Refresh and review the current credits.'},
                status=status.HTTP_409_CONFLICT,
            )

        return Response(SubjectMatchSerializer(match).data, status=status.HTTP_201_CREATED)

    @action(detail=True, methods=['post'])
    def override(self, request, pk=None):
        if request.user.role not in ['evaluator', 'admin']:
            return Response({'error': 'Not authorized'}, status=status.HTTP_403_FORBIDDEN)
        
        match = self.get_object()
        new_curriculum_id = request.data.get('curriculum_subject_id')
        new_tor_subject_id = request.data.get('tor_subject_id')
        new_work_experience_id = request.data.get('work_experience_id')
        new_certificate_valuation_id = request.data.get('certificate_valuation_id')
        selected_evidence = [
            bool(new_tor_subject_id),
            bool(new_work_experience_id),
            bool(new_certificate_valuation_id),
        ]
        if any(selected_evidence) and sum(selected_evidence) != 1:
            return Response(
                {'error': 'Select at most one TOR subject, work experience, or certificate valuation.'},
                status=status.HTTP_400_BAD_REQUEST,
            )
        try:
            new_curriculum_id = uuid.UUID(str(new_curriculum_id)) if new_curriculum_id else None
            new_tor_subject_id = uuid.UUID(str(new_tor_subject_id)) if new_tor_subject_id else None
            new_work_experience_id = (
                uuid.UUID(str(new_work_experience_id)) if new_work_experience_id else None
            )
            new_certificate_valuation_id = (
                uuid.UUID(str(new_certificate_valuation_id))
                if new_certificate_valuation_id else None
            )
        except (TypeError, ValueError, AttributeError):
            return Response(
                {'error': 'Course and evidence IDs must be valid UUIDs.'},
                status=status.HTTP_400_BAD_REQUEST,
            )

        application = match.application
        curriculum_subject = match.curriculum_subject
        if new_curriculum_id:
            curriculum_subject = CurriculumSubject.objects.filter(
                id=new_curriculum_id,
                program_id=application.program_id,
            ).first()
            if not curriculum_subject:
                return Response(
                    {'error': 'Curriculum subject not found for this application program.'},
                    status=status.HTTP_404_NOT_FOUND,
                )

        tor_subject = match.tor_subject
        work_experience = match.work_experience
        certificate_valuation = match.certificate_valuation
        source = match.source
        if new_tor_subject_id:
            source = 'tor'
            tor_subject = TORSubject.objects.filter(
                id=new_tor_subject_id,
                application=application,
            ).first()
            work_experience = None
            certificate_valuation = None
        elif new_work_experience_id:
            source = 'work_experience'
            work_experience = WorkExperience.objects.filter(
                id=new_work_experience_id,
                application=application,
            ).first()
            tor_subject = None
            certificate_valuation = None
        elif new_certificate_valuation_id:
            source = 'certification'
            certificate_valuation = CertificateValuation.objects.filter(
                id=new_certificate_valuation_id,
                document__application=application,
                document__document_type='certificate',
            ).select_related('document').first()
            tor_subject = None
            work_experience = None

        target_status = request.data.get('status', 'approved')
        if target_status not in dict(SubjectMatch.STATUS_CHOICES):
            return Response({'error': 'Invalid match status.'}, status=status.HTTP_400_BAD_REQUEST)
        if target_status in CREDITED_STATUSES:
            if not curriculum_subject:
                return Response(
                    {'error': 'A curriculum subject is required before credit can be approved.'},
                    status=status.HTTP_400_BAD_REQUEST,
                )
            validation_error = _validate_credit_candidate(
                application,
                curriculum_subject,
                source,
                tor_subject=tor_subject,
                work_experience=work_experience,
                certificate_valuation=certificate_valuation,
            )
            if validation_error:
                return Response({'error': validation_error}, status=status.HTTP_400_BAD_REQUEST)

        evidence = {
            'tor': tor_subject,
            'work_experience': work_experience,
            'certification': certificate_valuation,
        }.get(source)

        try:
            with transaction.atomic():
                Application.objects.select_for_update().get(id=application.id)
                match = SubjectMatch.objects.select_for_update().get(id=match.id)
                if target_status in CREDITED_STATUSES:
                    conflict = _credit_conflict(
                        application,
                        curriculum_subject,
                        source,
                        evidence,
                        exclude_match_id=match.id,
                    )
                    if conflict:
                        return Response({'error': conflict}, status=status.HTTP_409_CONFLICT)

                match.curriculum_subject = curriculum_subject
                match.tor_subject = tor_subject
                match.work_experience = work_experience
                match.certificate_valuation = certificate_valuation
                match.source = source
                match.status = target_status
                if 'note' in request.data:
                    match.evaluator_note = request.data.get('note', '')
                match.save()
                if target_status in CREDITED_STATUSES:
                    _remove_pending_credit_conflicts(match)
        except IntegrityError:
            return Response(
                {'error': 'This course or evidence was credited by another request. Refresh and review the current credits.'},
                status=status.HTTP_409_CONFLICT,
            )

        return Response(SubjectMatchSerializer(match).data)

    def destroy(self, request, *args, **kwargs):
        if request.user.role not in ['evaluator', 'admin']:
            return Response({'error': 'Not authorized'}, status=status.HTTP_403_FORBIDDEN)
        return super().destroy(request, *args, **kwargs)

class ChatConversationViewSet(viewsets.ModelViewSet):
    serializer_class = ChatConversationSerializer
    permission_classes = [AllowAny]
    
    def get_queryset(self):
        if self.request.user.is_authenticated:
            return ChatConversation.objects.filter(user=self.request.user)
        return ChatConversation.objects.filter(user__isnull=True)
    
    def perform_create(self, serializer):
        if self.request.user.is_authenticated:
            serializer.save(user=self.request.user)
        else:
            serializer.save()

@api_view(['GET'])
@permission_classes([AllowAny])
def health_check(request):
    return Response({
        'status': 'ok',
        'message': 'ACCREDIA API is running',
        'version': '1.0.0'
    })

@api_view(['GET'])
@permission_classes([IsAuthenticated])
def dashboard_stats(request):
    """Get dashboard statistics based on user role"""
    user = request.user
    stats = {}
    
    if user.role == 'applicant':
        applications = Application.objects.filter(applicant=user)
        stats = {
            'total_applications': applications.count(),
            'draft': applications.filter(status='draft').count(),
            'submitted': applications.filter(status='submitted').count(),
            'under_review': applications.filter(status='under_review').count(),
            'finalized': applications.filter(status='finalized').count(),
        }
    elif user.role == 'evaluator':
        applications = Application.objects.exclude(status='draft')
        stats = {
            'total': applications.count(),
            'pending_review': applications.filter(status__in=['submitted', 'processing', 'under_review']).count(),
            'finalized': applications.filter(status='finalized').count(),
            'rejected': applications.filter(status='rejected').count(),
        }
    elif user.role == 'admin':
        stats = {
            'total_applications': Application.objects.count(),
            'total_users': User.objects.count(),
            'total_applicants': User.objects.filter(role='applicant').count(),
            'total_evaluators': User.objects.filter(role='evaluator').count(),
            'finalized_applications': Application.objects.filter(status='finalized').count(),
            'pending_applications': Application.objects.exclude(status__in=['finalized', 'rejected', 'draft']).count(),
        }
    
    return Response(stats)
