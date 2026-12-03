from django.http import HttpResponse
from rest_framework import status
from rest_framework.decorators import api_view, permission_classes
from rest_framework.permissions import IsAuthenticated
from rest_framework.response import Response

from .audit_log_service import audit_log_service, serialize_audit_entry
from .models import Application


@api_view(['GET'])
@permission_classes([IsAuthenticated])
def get_application_audit_logs(request, application_id):
    """
    Return the chronological immutable certificate audit trail and hash-chain
    verification status for an application.

    Evaluators and Admins may access any application's audit trail.
    Applicants may access their own finalized or rejected application's audit trail
    for inclusion in their Evaluation Summary Report PDF.
    """
    try:
        application = Application.objects.get(id=application_id)
    except Application.DoesNotExist:
        return Response({'error': 'Application not found'}, status=status.HTTP_404_NOT_FOUND)

    user = request.user
    if user.role not in ['evaluator', 'admin']:
        if application.applicant != user:
            return Response({'error': 'Not authorized'}, status=status.HTTP_403_FORBIDDEN)
        if application.status not in ['finalized', 'rejected']:
            return Response(
                {'error': 'Audit trail is available after evaluation finalization.'},
                status=status.HTTP_403_FORBIDDEN,
            )

    action_filter = request.query_params.get('action')
    cert_filter = request.query_params.get('certificate_reference')
    entries = list(
        audit_log_service.get_application_audit_logs(
            application.id,
            action=action_filter,
            certificate_reference=cert_filter,
        )
    )
    chain_verification = audit_log_service.verify_chain(entries)
    global_chain = audit_log_service.verify_chain()

    return Response({
        'application_id': str(application.id),
        'total_entries': len(entries),
        'chain_verification': {
            **chain_verification,
            'global_chain_valid': global_chain['valid'],
            'global_latest_hash': global_chain['latest_hash'],
        },
        'audit_logs': [serialize_audit_entry(entry) for entry in entries],
    })


@api_view(['GET'])
@permission_classes([IsAuthenticated])
def admin_qa_audit_logs(request):
    """
    Admin QA Console endpoint returning institution-wide immutable certificate
    audit logs, hash-chain integrity check, and UAT compliance metrics.
    """
    if request.user.role != 'admin':
        return Response(
            {'error': 'Only administrators can access the system-wide QA audit log.'},
            status=status.HTTP_403_FORBIDDEN,
        )

    export_data = audit_log_service.build_qa_export_data(
        application_id=request.query_params.get('application_id'),
        action=request.query_params.get('action'),
        user_id=request.query_params.get('user_id'),
        search=request.query_params.get('search'),
        date_from=request.query_params.get('date_from'),
        date_to=request.query_params.get('date_to'),
    )
    return Response(export_data)


@api_view(['GET'])
@permission_classes([IsAuthenticated])
def admin_qa_audit_export(request):
    """
    Admin QA Export endpoint downloading filtered immutable audit logs in CSV
    (default) or JSON format for CHED Quality Assurance inspection.
    """
    if request.user.role != 'admin':
        return Response(
            {'error': 'Only administrators can export QA audit logs.'},
            status=status.HTTP_403_FORBIDDEN,
        )

    export_format = (request.query_params.get('export_format') or request.query_params.get('format') or 'csv').lower()
    filters = {
        'application_id': request.query_params.get('application_id'),
        'action': request.query_params.get('action'),
        'user_id': request.query_params.get('user_id'),
        'search': request.query_params.get('search'),
        'date_from': request.query_params.get('date_from'),
        'date_to': request.query_params.get('date_to'),
    }

    if export_format == 'json':
        payload = audit_log_service.build_qa_export_data(**filters)
        payload['exported_by'] = {
            'user_id': str(request.user.id),
            'email': request.user.email,
            'full_name': request.user.full_name,
        }
        response = Response(payload)
        response['Content-Disposition'] = 'attachment; filename="ched-qa-audit-export.json"'
        return response

    csv_content = audit_log_service.export_qa_csv(**filters)
    response = HttpResponse(csv_content, content_type='text/csv; charset=utf-8')
    response['Content-Disposition'] = 'attachment; filename="ched-qa-audit-export.csv"'
    return response


@api_view(['GET'])
@permission_classes([IsAuthenticated])
def admin_verify_audit_chain(request):
    """Run full cryptographic hash-chain verification across all audit entries."""
    if request.user.role != 'admin':
        return Response(
            {'error': 'Only administrators can verify the global audit hash chain.'},
            status=status.HTTP_403_FORBIDDEN,
        )

    return Response(audit_log_service.verify_chain())
