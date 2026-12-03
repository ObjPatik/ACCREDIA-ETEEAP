from django.contrib import admin
from .models import CertificateAuditLog, UATFeedback


@admin.register(CertificateAuditLog)
class CertificateAuditLogAdmin(admin.ModelAdmin):
    list_display = ('timestamp', 'action', 'user_id_snapshot', 'actor_role', 'application_reference', 'curriculum_code', 'cvs_score')
    list_filter = ('action', 'actor_role', 'program_code')
    search_fields = ('application_reference', 'certificate_reference', 'certificate_title', 'credential_id', 'user_id_snapshot', 'rationale')
    readonly_fields = [f.name for f in CertificateAuditLog._meta.fields]

    def has_add_permission(self, request):
        return False

    def has_change_permission(self, request, obj=None):
        return False

    def has_delete_permission(self, request, obj=None):
        return False


@admin.register(UATFeedback)
class UATFeedbackAdmin(admin.ModelAdmin):
    list_display = ('created_at', 'evaluator_name', 'sus_score', 'turnaround_seconds', 'turnaround_reduction_pct')
    readonly_fields = ('created_at',)
