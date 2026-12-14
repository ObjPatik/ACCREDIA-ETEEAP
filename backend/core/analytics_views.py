from django.db.models import Avg, Count, Q
from rest_framework.decorators import api_view, permission_classes
from rest_framework.response import Response

from .models import (
    AccreditedIssuer,
    CertificateAuditLog,
    CertificateValuation,
    SubjectMatch,
)
from .permissions import IsAdmin


@api_view(['GET'])
@permission_classes([IsAdmin])
def admin_analytics(request):
    valuations = CertificateValuation.objects.all()
    total_valuations = valuations.count()
    cvs_distribution = valuations.aggregate(
        range_0_20=Count('id', filter=Q(total_score__lt=20)),
        range_20_40=Count('id', filter=Q(total_score__gte=20, total_score__lt=40)),
        range_40_60=Count('id', filter=Q(total_score__gte=40, total_score__lt=60)),
        range_60_80=Count('id', filter=Q(total_score__gte=60, total_score__lt=80)),
        range_80_100=Count('id', filter=Q(total_score__gte=80)),
    )
    average_cvs = valuations.aggregate(avg=Avg('total_score'))['avg']

    active_issuers = {
        name.strip().lower()
        for name in AccreditedIssuer.objects.filter(is_active=True)
        .values_list('issuer_name', flat=True)
    }
    verified = 0
    for name in valuations.values_list('issuer_name', flat=True):
        if (name or '').strip().lower() in active_issuers:
            verified += 1
    by_tier = list(
        valuations.values('issuer_tier').annotate(count=Count('id')).order_by('-count')
    )

    decided = SubjectMatch.objects.filter(
        status__in=['approved', 'rejected', 'overridden']
    )
    decided_count = decided.count()
    overridden_count = decided.filter(status='overridden').count()
    override_rate = (
        round(overridden_count / decided_count * 100, 2) if decided_count else 0
    )
    audit_override_events = CertificateAuditLog.objects.filter(
        action='evaluator_override'
    ).count()

    return Response({
        'total_certificates_valued': total_valuations,
        'average_cvs': round(float(average_cvs), 2) if average_cvs is not None else None,
        'cvs_distribution': cvs_distribution,
        'issuer_verification': {
            'registered_active_issuers': len(active_issuers),
            'verified_certificates': verified,
            'unverified_certificates': total_valuations - verified,
            'by_tier': by_tier,
        },
        'credit_overrides': {
            'decided_matches': decided_count,
            'overridden_matches': overridden_count,
            'override_rate_percent': override_rate,
            'audit_override_events': audit_override_events,
        },
    })