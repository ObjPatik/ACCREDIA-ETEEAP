from rest_framework import serializers
from django.conf import settings
from django.contrib.auth import authenticate
from django.core.files.storage import default_storage
import requests
from .models import (
    User, Program, CurriculumSubject, Application,
    TORDocument, TORSubject, SubjectMatch, Prediction,
    Report, ChatConversation, ChatMessage,
    WorkExperience, ApplicantDocument, CertificateAuditLog, UATFeedback,
    RubricConfiguration, RubricAssessment, CertificateRubricAssessment,
    CertificateValuation, AccreditedIssuer
)

class UserSerializer(serializers.ModelSerializer):
    class Meta:
        model = User
        fields = ['id', 'email', 'full_name', 'role', 'created_at']
        read_only_fields = ['id', 'created_at']

class RegisterSerializer(serializers.ModelSerializer):
    password = serializers.CharField(write_only=True, required=True, min_length=8)
    
    class Meta:
        model = User
        fields = ['email', 'password', 'full_name', 'role']
        read_only_fields = ['role']
    
    def create(self, validated_data):
        user = User.objects.create_user(
            email=validated_data['email'],
            password=validated_data['password'],
            full_name=validated_data['full_name'],
            role=validated_data.get('role', 'applicant')
        )
        return user

class LoginSerializer(serializers.Serializer):
    email = serializers.EmailField()
    password = serializers.CharField(write_only=True)

    def _authenticate_with_supabase(self, email, password):
        supabase_url = getattr(settings, 'SUPABASE_URL', '').strip().rstrip('/')
        supabase_anon_key = getattr(settings, 'SUPABASE_ANON_KEY', '').strip()

        if not supabase_url or not supabase_anon_key:
            return None

        try:
            response = requests.post(
                f'{supabase_url}/auth/v1/token?grant_type=password',
                headers={
                    'apikey': supabase_anon_key,
                    'Authorization': f'Bearer {supabase_anon_key}',
                    'Content-Type': 'application/json',
                },
                json={'email': email, 'password': password},
                timeout=15,
            )
        except requests.RequestException:
            return None

        if response.status_code != 200:
            return None

        payload = response.json()
        supabase_user = payload.get('user') or {}
        metadata = supabase_user.get('user_metadata') or {}
        full_name = (
            metadata.get('full_name')
            or metadata.get('name')
            or supabase_user.get('email', email).split('@')[0]
        )

        user, created = User.objects.get_or_create(
            email=email,
            defaults={
                'full_name': full_name,
                'role': 'applicant',
            }
        )

        updated_fields = []
        if created or not user.full_name:
            user.full_name = full_name
            updated_fields.append('full_name')

        if not user.check_password(password):
            user.set_password(password)
            updated_fields.append('password')

        if not user.is_active:
            user.is_active = True
            updated_fields.append('is_active')

        if updated_fields:
            user.save(update_fields=updated_fields)

        return user
    
    def validate(self, data):
        email = (data.get('email') or '').strip().lower()
        password = data.get('password')
        
        if email and password:
            user = authenticate(email=email, password=password)
            if not user:
                user = self._authenticate_with_supabase(email, password)
            if not user:
                raise serializers.ValidationError('Invalid credentials')
            if not user.is_active:
                raise serializers.ValidationError('User account is disabled')
        else:
            raise serializers.ValidationError('Must include email and password')
        
        data['user'] = user
        return data

class ProgramSerializer(serializers.ModelSerializer):
    class Meta:
        model = Program
        fields = ['id', 'code', 'name']


class AccreditedIssuerSerializer(serializers.ModelSerializer):
    aliases = serializers.ListField(
        child=serializers.CharField(max_length=255),
        required=False,
        default=list,
    )
    is_active = serializers.BooleanField(required=False, default=False)

    class Meta:
        model = AccreditedIssuer
        fields = ['id', 'issuer_name', 'aliases', 'is_active', 'updated_at']
        read_only_fields = ['id', 'updated_at']

    def validate_issuer_name(self, value):
        issuer_name = value.strip()
        if not issuer_name:
            raise serializers.ValidationError('Issuer name is required.')
        return issuer_name

    def validate_aliases(self, value):
        aliases = []
        seen = set()
        for alias in value:
            cleaned_alias = alias.strip()
            normalized_alias = cleaned_alias.casefold()
            if normalized_alias and normalized_alias not in seen:
                aliases.append(cleaned_alias)
                seen.add(normalized_alias)
        return aliases


class RubricConfigurationSerializer(serializers.ModelSerializer):
    program_code = serializers.CharField(source='program.code', read_only=True)
    transcript_weight = serializers.IntegerField(min_value=0, max_value=100, required=False)
    work_experience_weight = serializers.IntegerField(min_value=0, max_value=100, required=False)
    certificate_weight = serializers.IntegerField(min_value=0, max_value=100, required=False)

    class Meta:
        model = RubricConfiguration
        fields = [
            'program', 'program_code', 'transcript_weight',
            'work_experience_weight', 'certificate_weight', 'updated_at'
        ]
        read_only_fields = ['program', 'program_code', 'updated_at']

    def validate(self, attrs):
        if self.instance:
            weights = {
                'transcript_weight': self.instance.transcript_weight,
                'work_experience_weight': self.instance.work_experience_weight,
                'certificate_weight': self.instance.certificate_weight,
            }
        else:
            weights = {
                'transcript_weight': 50,
                'work_experience_weight': 35,
                'certificate_weight': 15,
            }
        weights.update({
            key: value for key, value in attrs.items()
            if key in weights
        })
        if sum(weights.values()) != 100:
            raise serializers.ValidationError('Rubric weights must total 100%.')
        return attrs


class RubricAssessmentSerializer(serializers.ModelSerializer):
    transcript_rating = serializers.IntegerField(min_value=0, max_value=4, allow_null=True, required=False)
    work_experience_rating = serializers.IntegerField(min_value=0, max_value=4, allow_null=True, required=False)
    certificate_rating = serializers.IntegerField(min_value=0, max_value=4, allow_null=True, required=False)
    weighted_score = serializers.FloatField(read_only=True)

    class Meta:
        model = RubricAssessment
        fields = [
            'transcript_rating', 'work_experience_rating', 'certificate_rating',
            'notes', 'weights_snapshot', 'weighted_score', 'updated_at'
        ]
        read_only_fields = ['weights_snapshot', 'weighted_score', 'updated_at']


class CertificateRubricAssessmentSerializer(serializers.ModelSerializer):
    ratings = serializers.JSONField(required=False)

    class Meta:
        model = CertificateRubricAssessment
        fields = ['ratings', 'notes', 'updated_at']
        read_only_fields = ['updated_at']

    def validate_ratings(self, value):
        allowed_fields = {'issuer_tier', 'contact_hours', 'assessment_rigor', 'recency'}
        if not isinstance(value, dict):
            raise serializers.ValidationError('Ratings must be an object.')

        unknown_fields = set(value) - allowed_fields
        if unknown_fields:
            raise serializers.ValidationError(
                f"Unknown rubric criteria: {', '.join(sorted(unknown_fields))}."
            )

        for field, rating in value.items():
            if rating is not None and (
                isinstance(rating, bool)
                or not isinstance(rating, int)
                or rating < 0
                or rating > 4
            ):
                raise serializers.ValidationError(
                    f'{field} must be an integer from 0 to 4, or null.'
                )
        return value


class CurriculumSubjectSerializer(serializers.ModelSerializer):
    class Meta:
        model = CurriculumSubject
        fields = ['id', 'program', 'code', 'title', 'description', 'units', 'year', 'semester', 'prerequisites']

class WorkExperienceSerializer(serializers.ModelSerializer):
    class Meta:
        model = WorkExperience
        fields = [
            'id', 'application', 'company_name', 'job_title', 'years',
            'job_description', 'start_date', 'end_date', 'is_current', 'created_at'
        ]
        read_only_fields = ['id', 'created_at']


class CertificateValuationSerializer(serializers.ModelSerializer):
    verified_by_name = serializers.CharField(source='verified_by.full_name', read_only=True)

    class Meta:
        model = CertificateValuation
        fields = [
            'id', 'document', 'certificate_title', 'competency_descriptors',
            'issuer_name', 'issuer_tier',
            'issue_date', 'contact_hours', 'assessment_rigor', 'verification_note',
            'total_score', 'criterion_breakdown', 'rubric_snapshot', 'rubric_version',
            'subject_recommendations', 'recommendation_model', 'recommendations_generated_at',
            'verified_by', 'verified_by_name', 'verified_at', 'created_at', 'updated_at',
        ]
        read_only_fields = fields


class CertificateValuationInputSerializer(serializers.Serializer):
    certificate_title = serializers.CharField(max_length=255)
    competency_descriptors = serializers.CharField(max_length=10000)
    issuer_name = serializers.CharField(max_length=255)
    issuer_tier = serializers.ChoiceField(choices=CertificateValuation.ISSUER_TIER_CHOICES)
    issue_date = serializers.DateField()
    contact_hours = serializers.DecimalField(
        max_digits=7,
        decimal_places=2,
        min_value=0,
    )
    assessment_rigor = serializers.ChoiceField(
        choices=CertificateValuation.ASSESSMENT_RIGOR_CHOICES
    )
    verification_note = serializers.CharField()
    confirm_verified = serializers.BooleanField()

    def validate_verification_note(self, value):
        value = value.strip()
        if not value:
            raise serializers.ValidationError('A verification note is required.')
        return value

    def validate_competency_descriptors(self, value):
        value = value.strip()
        if len(value) < 12:
            raise serializers.ValidationError(
                'Enter the certificate competencies or learning outcomes, not only a short label.'
            )
        return value

    def validate_confirm_verified(self, value):
        if not value:
            raise serializers.ValidationError(
                'Confirm that the certificate metadata was checked against the document.'
            )
        return value


class ApplicantDocumentSerializer(serializers.ModelSerializer):
    file_available = serializers.SerializerMethodField()
    certificate_valuation = serializers.SerializerMethodField()

    def get_file_available(self, obj):
        try:
            return default_storage.exists(obj.file_path)
        except Exception:
            return False

    def get_certificate_valuation(self, obj):
        if obj.document_type != 'certificate':
            return None
        try:
            valuation = obj.certificate_valuation
        except CertificateValuation.DoesNotExist:
            return None
        return CertificateValuationSerializer(valuation).data

    class Meta:
        model = ApplicantDocument
        fields = [
            'id', 'application', 'document_type', 'file_name', 'file_path',
            'file_size', 'file_sha256', 'mime_type', 'ocr_status', 'ocr_error',
            'extracted_text', 'certificate_metadata', 'scan_dpi',
            'legibility_warning', 'certificate_verification_status',
            'certificate_issuer_accredited', 'certificate_verified_issuer',
            'certificate_verification_message', 'uploaded_at',
            'file_available', 'certificate_valuation',
        ]
        read_only_fields = [
            'id', 'uploaded_at', 'ocr_status', 'ocr_error', 'extracted_text',
            'certificate_metadata', 'scan_dpi', 'legibility_warning', 'ocr_raw',
            'certificate_verification_status', 'certificate_issuer_accredited',
            'certificate_verified_issuer', 'certificate_verification_message',
            'certificate_valuation',
        ]

class TORDocumentSerializer(serializers.ModelSerializer):
    class Meta:
        model = TORDocument
        fields = ['id', 'application', 'file_path', 'ocr_status', 'ocr_raw', 'uploaded_at']
        read_only_fields = ['id', 'uploaded_at', 'ocr_status', 'ocr_raw']

class TORSubjectSerializer(serializers.ModelSerializer):
    class Meta:
        model = TORSubject
        fields = ['id', 'application', 'code', 'title', 'grade', 'units', 'year_level', 'semester', 'school_year', 'term_label', 'raw_text']

class SubjectMatchSerializer(serializers.ModelSerializer):
    tor_subject = TORSubjectSerializer(read_only=True)
    curriculum_subject = CurriculumSubjectSerializer(read_only=True)
    work_experience = WorkExperienceSerializer(read_only=True)
    certificate_valuation = CertificateValuationSerializer(read_only=True)
    
    class Meta:
        model = SubjectMatch
        fields = [
            'id', 'application', 'tor_subject', 'curriculum_subject', 'work_experience',
            'certificate_valuation',
            'source', 'confidence', 'status', 'evaluator_note', 'flagged_by_applicant',
            'applicant_note', 'matching_reason'
        ]

class ApplicationSerializer(serializers.ModelSerializer):
    applicant = UserSerializer(read_only=True)
    program = ProgramSerializer(read_only=True)
    program_id = serializers.UUIDField(write_only=True, required=False)
    work_experiences = WorkExperienceSerializer(many=True, read_only=True)
    documents = ApplicantDocumentSerializer(many=True, read_only=True)
    tor_subjects = TORSubjectSerializer(many=True, read_only=True)
    
    class Meta:
        model = Application
        fields = [
            'id', 'applicant', 'program', 'program_id', 'status',
            'phone', 'address', 'birth_date',
            'recommended_program', 'recommendation_reasoning',
            'created_at', 'finalized_at', 'evaluator_note', 'evaluation_error',
            'work_experiences', 'documents', 'tor_subjects'
        ]
        read_only_fields = [
            'id', 'status', 'created_at', 'finalized_at',
            'evaluator_note', 'evaluation_error',
        ]

class PredictionSerializer(serializers.ModelSerializer):
    class Meta:
        model = Prediction
        fields = ['id', 'application', 'semesters_min', 'semesters_max', 'plan_json', 'created_at']
        read_only_fields = ['id', 'created_at']

class ReportSerializer(serializers.ModelSerializer):
    class Meta:
        model = Report
        fields = ['id', 'application', 'file_path', 'generated_at']
        read_only_fields = ['id', 'generated_at']

class ChatMessageSerializer(serializers.ModelSerializer):
    class Meta:
        model = ChatMessage
        fields = ['id', 'conversation', 'role', 'content', 'created_at']
        read_only_fields = ['id', 'created_at']

class ChatConversationSerializer(serializers.ModelSerializer):
    messages = ChatMessageSerializer(many=True, read_only=True)
    
    class Meta:
        model = ChatConversation
        fields = ['id', 'user', 'created_at', 'messages']
        read_only_fields = ['id', 'created_at']


class CertificateAuditLogSerializer(serializers.ModelSerializer):
    action_label = serializers.CharField(source='get_action_display', read_only=True)
    user_id = serializers.CharField(source='user_id_snapshot', read_only=True)
    application_id = serializers.SerializerMethodField()

    def get_application_id(self, obj):
        return str(obj.application_id) if obj.application_id else obj.application_reference

    class Meta:
        model = CertificateAuditLog
        fields = [
            'id', 'application_id', 'application_reference', 'applicant_name', 'program_code',
            'document_id', 'certificate_reference', 'certificate_title', 'credential_id',
            'subject_match_id', 'curriculum_code', 'user_id', 'actor_email', 'actor_name',
            'actor_role', 'action', 'action_label', 'timestamp', 'rationale', 'cvs_score',
            'cvs_breakdown', 'previous_state', 'new_state', 'metadata', 'previous_hash',
            'entry_hash',
        ]
        read_only_fields = fields


class UATFeedbackSerializer(serializers.ModelSerializer):
    class Meta:
        model = UATFeedback
        fields = [
            'id', 'evaluator', 'application', 'evaluator_name', 'sus_score',
            'turnaround_seconds', 'baseline_seconds', 'turnaround_reduction_pct',
            'responses_json', 'comments', 'created_at',
        ]
        read_only_fields = ['id', 'created_at']
