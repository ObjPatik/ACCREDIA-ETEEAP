from django.urls import path, include
from rest_framework.routers import DefaultRouter
from . import views, upload_views, audit_views, analytics_views, secure_file_views

router = DefaultRouter()
router.register(r'accredited-issuers', views.AccreditedIssuerViewSet, basename='accredited-issuer')
router.register(r'programs', views.ProgramViewSet, basename='program')
router.register(r'curriculum-subjects', views.CurriculumSubjectViewSet, basename='curriculum-subject')
router.register(r'applications', views.ApplicationViewSet, basename='application')
router.register(r'work-experiences', views.WorkExperienceViewSet, basename='work-experience')
router.register(r'documents', views.ApplicantDocumentViewSet, basename='document')
router.register(r'tor-documents', views.TORDocumentViewSet, basename='tor-document')
router.register(r'subject-matches', views.SubjectMatchViewSet, basename='subject-match')
router.register(r'chat-conversations', views.ChatConversationViewSet, basename='chat-conversation')

urlpatterns = [
    path('', views.health_check, name='health-check'),
    path('auth/register/', views.register, name='register'),
    path('auth/login/', views.login, name='login'),
    path('auth/google/', views.google_auth, name='google-auth'),
    path('auth/me/', views.me, name='me'),
    path('auth/profile/', views.me, name='profile'),
    path('auth/change-password/', views.change_password, name='change-password'),
    path('dashboard/stats/', views.dashboard_stats, name='dashboard-stats'),
    path('rubric-config/', views.RubricConfigurationView.as_view(), name='rubric-config'),
    path('upload/document/', upload_views.upload_document, name='upload-document'),
    path('documents/<uuid:document_id>/preview/', upload_views.preview_document, name='preview-document'),
    path('upload/curriculum/', upload_views.upload_curriculum, name='upload-curriculum'),
    path('work-experience/add/', upload_views.add_work_experience, name='add-work-experience'),
    path('application/process/', upload_views.process_application, name='process-application'),
    path('recommend-course/', upload_views.recommend_course, name='recommend-course'),
    path('predictions/', upload_views.get_predictions, name='get-predictions'),
    path('chat/message/', upload_views.chat_message, name='chat-message'),
    path('applications/<uuid:application_id>/certificate-valuation/', upload_views.get_certificate_valuation, name='certificate-valuation'),
    path('applications/<uuid:application_id>/certificate-valuation/audit/', upload_views.save_certificate_audit_decision, name='certificate-audit'),
    path('applications/<uuid:application_id>/audit-logs/', audit_views.get_application_audit_logs, name='application-audit-logs'),
    path('admin/qa-audit-logs/', audit_views.admin_qa_audit_logs, name='admin-qa-audit-logs'),
    path('admin/qa-audit-logs/export/', audit_views.admin_qa_audit_export, name='admin-qa-audit-export'),
    path('admin/qa-audit-logs/verify/', audit_views.admin_verify_audit_chain, name='admin-qa-audit-verify'),
    path('admin/analytics/', analytics_views.admin_analytics, name='admin-analytics'),
    path('documents/<uuid:document_id>/signed-url/', secure_file_views.create_signed_document_url, name='signed-document-url'),
    path('documents/signed/<str:token>/', secure_file_views.open_signed_document, name='signed-document'),
    path('certificate-review/uat-feedback/', upload_views.record_uat_feedback, name='certificate-uat-feedback'),
    path('', include(router.urls)),
]