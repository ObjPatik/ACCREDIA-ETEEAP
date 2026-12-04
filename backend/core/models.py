from django.contrib.auth.models import AbstractBaseUser, BaseUserManager, PermissionsMixin
from django.core.validators import MinValueValidator
from django.db import models
from django.utils import timezone
import uuid

class UserManager(BaseUserManager):
    def create_user(self, email, password=None, **extra_fields):
        if not email:
            raise ValueError('Email is required')
        email = self.normalize_email(email)
        user = self.model(email=email, **extra_fields)
        if password:
            user.set_password(password)
        user.save(using=self._db)
        return user

    def create_superuser(self, email, password=None, **extra_fields):
        extra_fields.setdefault('is_staff', True)
        extra_fields.setdefault('is_superuser', True)
        extra_fields.setdefault('role', 'admin')
        return self.create_user(email, password, **extra_fields)

class User(AbstractBaseUser, PermissionsMixin):
    ROLE_CHOICES = [
        ('applicant', 'Applicant'),
        ('evaluator', 'Evaluator'),
        ('admin', 'Administrator'),
    ]
    
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    email = models.EmailField(unique=True, max_length=255)
    full_name = models.CharField(max_length=255)
    role = models.CharField(max_length=20, choices=ROLE_CHOICES, default='applicant')
    is_active = models.BooleanField(default=True)
    is_staff = models.BooleanField(default=False)
    created_at = models.DateTimeField(default=timezone.now)
    
    google_id = models.CharField(max_length=255, null=True, blank=True, unique=True)
    
    objects = UserManager()
    
    USERNAME_FIELD = 'email'
    REQUIRED_FIELDS = ['full_name']
    
    class Meta:
        db_table = 'users'
        indexes = [
            models.Index(fields=['email']),
            models.Index(fields=['google_id']),
        ]
    
    def __str__(self):
        return self.email

class Program(models.Model):
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    code = models.CharField(max_length=20, unique=True)
    name = models.CharField(max_length=255)
    
    class Meta:
        db_table = 'programs'
    
    def __str__(self):
        return f"{self.code} - {self.name}"

class CurriculumSubject(models.Model):
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    program = models.ForeignKey(Program, on_delete=models.CASCADE, related_name='subjects')
    code = models.CharField(max_length=50)
    title = models.CharField(max_length=255)
    description = models.TextField()
    units = models.IntegerField()
    year = models.IntegerField()
    semester = models.IntegerField()
    prerequisites = models.JSONField(default=list, blank=True)
    
    class Meta:
        db_table = 'curriculum_subjects'
        indexes = [
            models.Index(fields=['program', 'code']),
        ]
    
    def __str__(self):
        return f"{self.code} - {self.title}"

class Application(models.Model):
    STATUS_CHOICES = [
        ('draft', 'Draft'),
        ('submitted', 'Submitted'),
        ('processing', 'Processing'),
        ('under_review', 'Under Review'),
        ('finalized', 'Finalized'),
        ('rejected', 'Rejected'),
    ]
    
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    applicant = models.ForeignKey(User, on_delete=models.CASCADE, related_name='applications')
    program = models.ForeignKey(Program, on_delete=models.CASCADE)
    status = models.CharField(max_length=20, choices=STATUS_CHOICES, default='draft')
    
    # Personal info
    phone = models.CharField(max_length=50, blank=True)
    address = models.TextField(blank=True)
    birth_date = models.DateField(null=True, blank=True)
    
    # AI Recommendation
    recommended_program = models.CharField(max_length=100, blank=True)
    recommendation_reasoning = models.TextField(blank=True)
    
    created_at = models.DateTimeField(default=timezone.now)
    finalized_at = models.DateTimeField(null=True, blank=True)
    evaluator_note = models.TextField(blank=True)
    evaluation_error = models.TextField(blank=True, default='')
    
    class Meta:
        db_table = 'applications'
        indexes = [
            models.Index(fields=['applicant', 'status']),
        ]
    
    def __str__(self):
        return f"Application {self.id} - {self.applicant.email}"

class RubricConfiguration(models.Model):
    program = models.OneToOneField(Program, on_delete=models.CASCADE, related_name='rubric_configuration')
    transcript_weight = models.PositiveSmallIntegerField(default=50)
    work_experience_weight = models.PositiveSmallIntegerField(default=35)
    certificate_weight = models.PositiveSmallIntegerField(default=15)
    updated_by = models.ForeignKey(
        User,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name='rubric_configurations_updated',
    )
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        db_table = 'rubric_configurations'

    def __str__(self):
        return f"Mock rubric - {self.program.code}"


class RubricAssessment(models.Model):
    application = models.OneToOneField(
        Application,
        on_delete=models.CASCADE,
        related_name='rubric_assessment',
    )
    transcript_rating = models.PositiveSmallIntegerField(null=True, blank=True)
    work_experience_rating = models.PositiveSmallIntegerField(null=True, blank=True)
    certificate_rating = models.PositiveSmallIntegerField(null=True, blank=True)
    notes = models.TextField(blank=True, default='')
    weights_snapshot = models.JSONField(default=dict, blank=True)
    updated_by = models.ForeignKey(
        User,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name='rubric_assessments_updated',
    )
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        db_table = 'rubric_assessments'

    def __str__(self):
        return f"Mock rubric assessment - {self.application_id}"

    @property
    def weighted_score(self):
        ratings = (
            ('transcript_rating', 'transcript_weight'),
            ('work_experience_rating', 'work_experience_weight'),
            ('certificate_rating', 'certificate_weight'),
        )
        weighted_points = 0
        assessed_weight = 0
        for rating_field, weight_field in ratings:
            rating = getattr(self, rating_field)
            weight = self.weights_snapshot.get(weight_field)
            if rating is not None and isinstance(weight, int):
                weighted_points += (rating / 4) * weight
                assessed_weight += weight
        if not assessed_weight:
            return None
        return round(weighted_points / assessed_weight * 100, 2)


class WorkExperience(models.Model):
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    application = models.ForeignKey(Application, on_delete=models.CASCADE, related_name='work_experiences')
    company_name = models.CharField(max_length=255)
    job_title = models.CharField(max_length=255)
    years = models.FloatField(default=0)
    job_description = models.TextField()
    start_date = models.DateField(null=True, blank=True)
    end_date = models.DateField(null=True, blank=True)
    is_current = models.BooleanField(default=False)
    created_at = models.DateTimeField(default=timezone.now)
    
    class Meta:
        db_table = 'work_experiences'
    
    def __str__(self):
        return f"{self.job_title} at {self.company_name}"


class AccreditedIssuer(models.Model):
    issuer_name = models.CharField(max_length=255, unique=True)
    aliases = models.JSONField(default=list, blank=True)
    is_active = models.BooleanField(default=False)
    created_at = models.DateTimeField(default=timezone.now)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        db_table = 'accredited_issuers'
        ordering = ['issuer_name']

    def __str__(self):
        return self.issuer_name


class ApplicantDocument(models.Model):
    DOCUMENT_TYPES = [
        ('tor', 'Transcript of Records'),
        ('psa', 'PSA Birth Certificate'),
        ('job_description', 'Job Description'),
        ('certificate', 'Certificate'),
        ('resume', 'Resume'),
        ('other', 'Other'),
    ]
    
    OCR_STATUS_CHOICES = [
        ('pending', 'Pending'),
        ('processing', 'Processing'),
        ('completed', 'Completed'),
        ('failed', 'Failed'),
        ('not_applicable', 'Not Applicable'),
    ]

    CERTIFICATE_VERIFICATION_CHOICES = [
        ('', 'Not Checked'),
        ('verified', 'Verified'),
        ('unaccredited', 'Unaccredited'),
        ('incomplete', 'Incomplete'),
    ]
    
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    application = models.ForeignKey(Application, on_delete=models.CASCADE, related_name='documents')
    document_type = models.CharField(max_length=30, choices=DOCUMENT_TYPES)
    file_name = models.CharField(max_length=255)
    file_path = models.CharField(max_length=500)
    file_size = models.IntegerField(default=0)
    file_sha256 = models.CharField(max_length=64, blank=True, default='')
    mime_type = models.CharField(max_length=100, blank=True)
    ocr_status = models.CharField(max_length=20, choices=OCR_STATUS_CHOICES, default='pending')
    ocr_error = models.TextField(blank=True, default='')
    ocr_raw = models.TextField(blank=True)
    extracted_text = models.TextField(blank=True)
    certificate_metadata = models.JSONField(default=dict, blank=True)
    certificate_verification_status = models.CharField(
        max_length=20,
        choices=CERTIFICATE_VERIFICATION_CHOICES,
        blank=True,
        default='',
    )
    certificate_issuer_accredited = models.BooleanField(null=True, blank=True)
    certificate_verified_issuer = models.CharField(max_length=255, blank=True, default='')
    certificate_verification_message = models.TextField(blank=True, default='')
    scan_dpi = models.FloatField(null=True, blank=True)
    legibility_warning = models.TextField(blank=True, default='')
    uploaded_at = models.DateTimeField(default=timezone.now)
    
    class Meta:
        db_table = 'applicant_documents'
        indexes = [
            models.Index(fields=['application', 'document_type']),
        ]
    
    def __str__(self):
        return f"{self.document_type} - {self.file_name}"


class CertificateRubricAssessment(models.Model):
    document = models.OneToOneField(
        ApplicantDocument,
        on_delete=models.CASCADE,
        related_name='certificate_rubric_assessment',
    )
    ratings = models.JSONField(default=dict, blank=True)
    notes = models.TextField(blank=True, default='')
    updated_by = models.ForeignKey(
        User,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name='certificate_rubric_assessments_updated',
    )
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        db_table = 'certificate_rubric_assessments'


class CertificateValuation(models.Model):
    ISSUER_TIER_CHOICES = [
        ('government_accredited', 'Government-accredited issuer'),
        ('recognized_hei', 'Recognized higher education institution'),
        ('professional_body', 'Professional body'),
        ('other_verified', 'Other verified issuer'),
    ]

    ASSESSMENT_RIGOR_CHOICES = [
        ('none', 'No assessment'),
        ('attendance', 'Attendance/completion only'),
        ('quiz', 'Quiz or knowledge check'),
        ('written_exam', 'Written examination'),
        ('practical', 'Practical assessment'),
        ('exam_and_practical', 'Written and practical assessment'),
    ]

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    document = models.OneToOneField(
        ApplicantDocument,
        on_delete=models.CASCADE,
        related_name='certificate_valuation',
        limit_choices_to={'document_type': 'certificate'},
    )
    certificate_title = models.CharField(max_length=255)
    competency_descriptors = models.TextField(blank=True, default='')
    issuer_name = models.CharField(max_length=255)
    issuer_tier = models.CharField(max_length=40, choices=ISSUER_TIER_CHOICES)
    issue_date = models.DateField()
    contact_hours = models.DecimalField(
        max_digits=7,
        decimal_places=2,
        validators=[MinValueValidator(0)],
    )
    assessment_rigor = models.CharField(max_length=30, choices=ASSESSMENT_RIGOR_CHOICES)
    verification_note = models.TextField()
    total_score = models.DecimalField(max_digits=5, decimal_places=2)
    criterion_breakdown = models.JSONField(default=dict)
    rubric_snapshot = models.JSONField(default=dict)
    rubric_version = models.CharField(max_length=50)
    subject_recommendations = models.JSONField(default=list, blank=True)
    recommendation_model = models.CharField(max_length=255, blank=True, default='')
    recommendations_generated_at = models.DateTimeField(null=True, blank=True)
    verified_by = models.ForeignKey(
        'User',
        on_delete=models.PROTECT,
        related_name='verified_certificate_valuations',
    )
    verified_at = models.DateTimeField(default=timezone.now)
    created_at = models.DateTimeField(default=timezone.now)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        db_table = 'certificate_valuations'

    def __str__(self):
        return f"Certificate valuation {self.id} - {self.total_score}"


# Keep TORDocument for backward compatibility
class TORDocument(models.Model):
    OCR_STATUS_CHOICES = [
        ('pending', 'Pending'),
        ('processing', 'Processing'),
        ('completed', 'Completed'),
        ('failed', 'Failed'),
    ]
    
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    application = models.ForeignKey(Application, on_delete=models.CASCADE, related_name='tor_documents')
    file_path = models.CharField(max_length=500)
    ocr_status = models.CharField(max_length=20, choices=OCR_STATUS_CHOICES, default='pending')
    ocr_raw = models.TextField(blank=True)
    uploaded_at = models.DateTimeField(default=timezone.now)
    
    class Meta:
        db_table = 'tor_documents'

class TORSubject(models.Model):
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    application = models.ForeignKey(Application, on_delete=models.CASCADE, related_name='tor_subjects')
    code = models.CharField(max_length=50)
    title = models.CharField(max_length=255)
    grade = models.CharField(max_length=10)
    units = models.IntegerField()
    year_level = models.IntegerField(default=1)
    semester = models.IntegerField(default=1)
    school_year = models.CharField(max_length=50, blank=True, default='')
    term_label = models.CharField(max_length=100, blank=True, default='')
    raw_text = models.TextField(blank=True)
    
    class Meta:
        db_table = 'tor_subjects'
        indexes = [
            models.Index(fields=['application']),
        ]
    
    def __str__(self):
        return f"{self.code} - {self.title}"

class SubjectMatch(models.Model):
    STATUS_CHOICES = [
        ('pending', 'Pending'),
        ('approved', 'Approved'),
        ('rejected', 'Rejected'),
        ('overridden', 'Overridden'),
    ]
    
    SOURCE_CHOICES = [
        ('tor', 'TOR'),
        ('work_experience', 'Work Experience'),
        ('certification', 'Certification'),
    ]
    
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    application = models.ForeignKey(Application, on_delete=models.CASCADE, related_name='subject_matches')
    tor_subject = models.ForeignKey(TORSubject, on_delete=models.CASCADE, null=True, blank=True)
    work_experience = models.ForeignKey(WorkExperience, on_delete=models.CASCADE, null=True, blank=True)
    certificate_valuation = models.ForeignKey(
        CertificateValuation,
        on_delete=models.CASCADE,
        null=True,
        blank=True,
        related_name='subject_matches',
    )
    curriculum_subject = models.ForeignKey(CurriculumSubject, on_delete=models.CASCADE, null=True, blank=True)
    source = models.CharField(max_length=30, choices=SOURCE_CHOICES, default='tor')
    confidence = models.FloatField(default=0.0)
    status = models.CharField(max_length=20, choices=STATUS_CHOICES, default='pending')
    evaluator_note = models.TextField(blank=True)
    flagged_by_applicant = models.BooleanField(default=False)
    applicant_note = models.TextField(blank=True)
    matching_reason = models.TextField(blank=True)
    
    class Meta:
        db_table = 'subject_matches'
        indexes = [
            models.Index(fields=['application', 'status']),
            models.Index(fields=['source']),
        ]
        constraints = [
            models.UniqueConstraint(
                fields=['application', 'curriculum_subject'],
                condition=models.Q(
                    status__in=['approved', 'overridden'],
                    curriculum_subject__isnull=False,
                ),
                name='uniq_active_credit_per_curriculum',
            ),
            models.UniqueConstraint(
                fields=['application', 'tor_subject'],
                condition=models.Q(
                    status__in=['approved', 'overridden'],
                    tor_subject__isnull=False,
                ),
                name='uniq_active_credit_per_tor_subject',
            ),
            models.UniqueConstraint(
                fields=['application', 'certificate_valuation'],
                condition=models.Q(
                    status__in=['approved', 'overridden'],
                    certificate_valuation__isnull=False,
                ),
                name='uniq_active_credit_per_certificate',
            ),
        ]
    
    def __str__(self):
        return f"Match {self.id} - {self.source} - {self.confidence}%"

class Prediction(models.Model):
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    application = models.ForeignKey(Application, on_delete=models.CASCADE, related_name='predictions')
    semesters_min = models.IntegerField()
    semesters_max = models.IntegerField()
    plan_json = models.JSONField()
    created_at = models.DateTimeField(default=timezone.now)
    
    class Meta:
        db_table = 'predictions'
    
    def __str__(self):
        return f"Prediction {self.id}"

class Report(models.Model):
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    application = models.ForeignKey(Application, on_delete=models.CASCADE, related_name='reports')
    file_path = models.CharField(max_length=500)
    generated_at = models.DateTimeField(default=timezone.now)
    
    class Meta:
        db_table = 'reports'
    
    def __str__(self):
        return f"Report {self.id}"

class ChatConversation(models.Model):
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    user = models.ForeignKey(User, on_delete=models.CASCADE, null=True, blank=True, related_name='conversations')
    created_at = models.DateTimeField(default=timezone.now)
    
    class Meta:
        db_table = 'chat_conversations'
    
    def __str__(self):
        return f"Conversation {self.id}"

class ChatMessage(models.Model):
    ROLE_CHOICES = [
        ('user', 'User'),
        ('assistant', 'Assistant'),
    ]
    
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    conversation = models.ForeignKey(ChatConversation, on_delete=models.CASCADE, related_name='messages')
    role = models.CharField(max_length=20, choices=ROLE_CHOICES)
    content = models.TextField()
    created_at = models.DateTimeField(default=timezone.now)
    
    class Meta:
        db_table = 'chat_messages'
        ordering = ['created_at']
    
    def __str__(self):
        return f"Message {self.id} - {self.role}"


class ImmutableAuditQuerySet(models.QuerySet):
    """QuerySet that enforces append-only immutability on audit trail rows."""

    def update(self, **kwargs):
        raise PermissionError('Audit log entries are immutable and cannot be modified.')

    def delete(self):
        raise PermissionError('Audit log entries are immutable and cannot be deleted.')


class ImmutableAuditManager(models.Manager):
    """Manager returning an immutable QuerySet for audit log records."""

    def get_queryset(self):
        return ImmutableAuditQuerySet(self.model, using=self._db)


class CertificateAuditLog(models.Model):
    """
    Append-only, hash-chained audit trail record for certificate extractions,
    CVS scoring, evaluator decisions/overrides, and CHED QA endorsements.
    """

    ACTION_CHOICES = [
        ('certificate_uploaded', 'Certificate Uploaded'),
        ('certificate_extraction', 'Certificate Extraction'),
        ('cvs_scored', 'CVS Scored'),
        ('match_approved', 'Match Approved'),
        ('match_rejected', 'Match Rejected'),
        ('evaluator_override', 'Evaluator Override'),
        ('rapid_endorse', 'Rapid Endorse'),
        ('ched_qa_endorsed', 'CHED QA Endorsed'),
        ('uat_feedback_recorded', 'UAT Feedback Recorded'),
    ]

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    application = models.ForeignKey(
        Application,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name='certificate_audit_logs',
    )
    application_reference = models.CharField(max_length=64, db_index=True, blank=True, default='')
    applicant_name = models.CharField(max_length=255, blank=True, default='')
    program_code = models.CharField(max_length=50, blank=True, default='BSIT')
    document = models.ForeignKey(
        ApplicantDocument,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name='certificate_audit_logs',
    )
    certificate_reference = models.CharField(max_length=255, db_index=True, blank=True, default='')
    certificate_title = models.CharField(max_length=255, blank=True, default='')
    credential_id = models.CharField(max_length=120, blank=True, default='')
    subject_match = models.ForeignKey(
        SubjectMatch,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name='certificate_audit_logs',
    )
    curriculum_code = models.CharField(max_length=50, blank=True, default='')

    # Actor snapshot preserved even if user record is modified or removed
    user = models.ForeignKey(
        User,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name='certificate_audit_logs',
    )
    user_id_snapshot = models.CharField(max_length=64, db_index=True)
    actor_email = models.CharField(max_length=255, blank=True, default='')
    actor_name = models.CharField(max_length=255, blank=True, default='')
    actor_role = models.CharField(max_length=30, blank=True, default='system')

    action = models.CharField(max_length=50, choices=ACTION_CHOICES, db_index=True)
    timestamp = models.DateTimeField(default=timezone.now, db_index=True, editable=False)
    rationale = models.TextField()

    cvs_score = models.FloatField(null=True, blank=True)
    cvs_breakdown = models.JSONField(default=dict, blank=True)
    previous_state = models.JSONField(default=dict, blank=True)
    new_state = models.JSONField(default=dict, blank=True)
    metadata = models.JSONField(default=dict, blank=True)

    previous_hash = models.CharField(max_length=64, blank=True, default='0' * 64, editable=False)
    entry_hash = models.CharField(max_length=64, unique=True, editable=False)

    objects = ImmutableAuditManager()

    class Meta:
        db_table = 'certificate_audit_logs'
        ordering = ['timestamp', 'id']
        indexes = [
            models.Index(fields=['application_reference', 'timestamp']),
            models.Index(fields=['action', 'timestamp']),
            models.Index(fields=['user_id_snapshot']),
        ]

    def save(self, *args, **kwargs):
        if not self._state.adding or CertificateAuditLog.objects.filter(pk=self.pk).exists():
            raise PermissionError('Audit log entries are immutable and cannot be modified.')
        super().save(*args, **kwargs)

    def delete(self, *args, **kwargs):
        raise PermissionError('Audit log entries are immutable and cannot be deleted.')

    def __str__(self):
        return f"[{self.timestamp.isoformat()}] {self.action} by {self.user_id_snapshot}"


class UATFeedback(models.Model):
    """Persisted UAT usability (SUS) and screening turnaround telemetry."""

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    evaluator = models.ForeignKey(
        User,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name='uat_feedback_entries',
    )
    application = models.ForeignKey(
        Application,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name='uat_feedback_entries',
    )
    evaluator_name = models.CharField(max_length=255, blank=True, default='')
    sus_score = models.FloatField()
    turnaround_seconds = models.FloatField(default=0.0)
    baseline_seconds = models.FloatField(default=180.0)
    turnaround_reduction_pct = models.FloatField(default=0.0)
    responses_json = models.JSONField(default=dict, blank=True)
    comments = models.TextField(blank=True, default='')
    created_at = models.DateTimeField(default=timezone.now, db_index=True)

    class Meta:
        db_table = 'uat_feedback'
        ordering = ['-created_at']

    def __str__(self):
        return f"UAT SUS={self.sus_score:.1f} ({self.evaluator_name})"
