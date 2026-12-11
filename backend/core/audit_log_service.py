import csv
import hashlib
import io
import json
import uuid
from datetime import datetime, timedelta, timezone as dt_timezone
from django.db import transaction
from django.db.models import Avg, Count, Q
from django.utils import timezone
from django.utils.dateparse import parse_date, parse_datetime

from .models import CertificateAuditLog, UATFeedback


ACTION_CERTIFICATE_UPLOADED = 'certificate_uploaded'
ACTION_CERTIFICATE_EXTRACTION = 'certificate_extraction'
ACTION_CVS_SCORED = 'cvs_scored'
ACTION_MATCH_APPROVED = 'match_approved'
ACTION_MATCH_REJECTED = 'match_rejected'
ACTION_EVALUATOR_OVERRIDE = 'evaluator_override'
ACTION_RAPID_ENDORSE = 'rapid_endorse'
ACTION_CHED_QA_ENDORSED = 'ched_qa_endorsed'
ACTION_UAT_FEEDBACK_RECORDED = 'uat_feedback_recorded'

ALLOWED_ACTIONS = {choice[0] for choice in CertificateAuditLog.ACTION_CHOICES}
GENESIS_HASH = '0' * 64


def _normalize_timestamp(ts=None):
    ts = ts or timezone.now()
    if timezone.is_naive(ts):
        return timezone.make_aware(ts, dt_timezone.utc)
    return ts.astimezone(dt_timezone.utc)


def _format_timestamp(ts):
    return _normalize_timestamp(ts).strftime('%Y-%m-%dT%H:%M:%S.%fZ')


def _strip_null_characters(value):
    if isinstance(value, str):
        return value.replace('\x00', '')
    if isinstance(value, list):
        return [_strip_null_characters(item) for item in value]
    if isinstance(value, dict):
        return {
            _strip_null_characters(key): _strip_null_characters(item)
            for key, item in value.items()
        }
    return value


def _json_safe(value):
    if value is None:
        return {}
    return _strip_null_characters(json.loads(json.dumps(value, default=str)))


def compute_entry_hash(
    *,
    entry_id,
    application_reference,
    certificate_reference,
    user_id_snapshot,
    action,
    timestamp,
    rationale,
    cvs_score,
    previous_state,
    new_state,
    previous_hash,
):
    """Compute a deterministic SHA-256 digest over immutable audit fields."""
    canonical = {
        'id': str(entry_id),
        'application_reference': str(application_reference or ''),
        'certificate_reference': str(certificate_reference or ''),
        'user_id': str(user_id_snapshot or 'SYSTEM'),
        'action': str(action),
        'timestamp': _format_timestamp(timestamp),
        'rationale': str(rationale or ''),
        'cvs_score': f'{float(cvs_score):.2f}' if cvs_score is not None else None,
        'previous_state': _json_safe(previous_state),
        'new_state': _json_safe(new_state),
        'previous_hash': str(previous_hash or GENESIS_HASH),
    }
    encoded = json.dumps(canonical, sort_keys=True, separators=(',', ':'), ensure_ascii=True).encode('utf-8')
    return hashlib.sha256(encoded).hexdigest()


def serialize_audit_entry(entry, hash_verified=None):
    """Return a JSON-serializable dictionary representation of a CertificateAuditLog."""
    if hash_verified is None:
        expected = compute_entry_hash(
            entry_id=entry.id,
            application_reference=entry.application_reference,
            certificate_reference=entry.certificate_reference,
            user_id_snapshot=entry.user_id_snapshot,
            action=entry.action,
            timestamp=entry.timestamp,
            rationale=entry.rationale,
            cvs_score=entry.cvs_score,
            previous_state=entry.previous_state,
            new_state=entry.new_state,
            previous_hash=entry.previous_hash,
        )
        hash_verified = expected == entry.entry_hash

    return {
        'id': str(entry.id),
        'application_id': str(entry.application_id) if entry.application_id else entry.application_reference,
        'application_reference': entry.application_reference,
        'applicant_name': entry.applicant_name,
        'program_code': entry.program_code,
        'document_id': str(entry.document_id) if entry.document_id else '',
        'certificate_reference': entry.certificate_reference,
        'certificate_title': entry.certificate_title,
        'credential_id': entry.credential_id,
        'subject_match_id': str(entry.subject_match_id) if entry.subject_match_id else '',
        'curriculum_code': entry.curriculum_code,
        'user_id': entry.user_id_snapshot,
        'actor_email': entry.actor_email,
        'actor_name': entry.actor_name,
        'actor_role': entry.actor_role,
        'action': entry.action,
        'action_label': entry.get_action_display(),
        'timestamp': _format_timestamp(entry.timestamp),
        'rationale': entry.rationale,
        'cvs_score': entry.cvs_score,
        'cvs_breakdown': entry.cvs_breakdown or {},
        'previous_state': entry.previous_state or {},
        'new_state': entry.new_state or {},
        'metadata': entry.metadata or {},
        'previous_hash': entry.previous_hash,
        'entry_hash': entry.entry_hash,
        'hash_verified': hash_verified,
    }


class AuditLogService:
    """
    Central CHED QA immutable audit logging service.

    Every certificate upload, extraction, CVS valuation, evaluator decision/override,
    endorsement, and UAT feedback event passes through this service to produce
    an append-only, hash-chained CertificateAuditLog entry.
    """

    def log_action(
        self,
        *,
        action,
        rationale,
        user=None,
        user_id=None,
        application=None,
        application_id=None,
        document=None,
        certificate_reference='',
        certificate_title='',
        credential_id='',
        subject_match=None,
        curriculum_code='',
        cvs_score=None,
        cvs_breakdown=None,
        previous_state=None,
        new_state=None,
        metadata=None,
        timestamp=None,
    ):
        if action not in ALLOWED_ACTIONS:
            raise ValueError(f'Invalid audit action: {action}')

        cleaned_rationale = str(rationale or '').replace('\x00', '').strip()
        if not cleaned_rationale:
            raise ValueError('Audit rationale is required and cannot be empty.')

        if user is not None and getattr(user, 'id', None) is not None:
            resolved_user = user
            resolved_user_id = str(user.id)
            actor_email = getattr(user, 'email', '') or ''
            actor_name = getattr(user, 'full_name', '') or actor_email or resolved_user_id
            actor_role = getattr(user, 'role', '') or 'user'
        else:
            resolved_user = None
            resolved_user_id = str(user_id or 'SYSTEM')
            actor_email = ''
            actor_name = 'ETEE_APP AI / System Engine' if resolved_user_id == 'SYSTEM' else resolved_user_id
            actor_role = 'system'

        if application is not None:
            app_ref = str(application.id)
            applicant_name = (
                application.applicant.full_name
                if getattr(application, 'applicant', None) and application.applicant.full_name
                else getattr(getattr(application, 'applicant', None), 'email', '')
            )
            program_code = (
                application.program.code
                if getattr(application, 'program', None) and application.program.code
                else 'BSIT'
            )
        else:
            app_ref = str(application_id or '')
            applicant_name = ''
            program_code = 'BSIT'

        cert_ref = str(certificate_reference or (document.id if document else '') or '')
        cert_title = str(certificate_title or (document.file_name if document else '') or '')
        cert_title = cert_title.replace('\x00', '')

        normalized_cvs_score = float(cvs_score) if cvs_score is not None else None
        norm_prev = _json_safe(previous_state)
        norm_new = _json_safe(new_state)
        norm_breakdown = _json_safe(cvs_breakdown)
        norm_meta = _json_safe(metadata)
        entry_id = uuid.uuid4()

        with transaction.atomic():
            latest = CertificateAuditLog.objects.select_for_update().order_by('-timestamp', '-id').first()
            previous_hash = latest.entry_hash if latest else GENESIS_HASH
            ts = _normalize_timestamp(timestamp)
            if latest and ts <= _normalize_timestamp(latest.timestamp):
                ts = _normalize_timestamp(latest.timestamp) + timedelta(microseconds=1)

            entry_hash = compute_entry_hash(
                entry_id=entry_id,
                application_reference=app_ref,
                certificate_reference=cert_ref,
                user_id_snapshot=resolved_user_id,
                action=action,
                timestamp=ts,
                rationale=cleaned_rationale,
                cvs_score=normalized_cvs_score,
                previous_state=norm_prev,
                new_state=norm_new,
                previous_hash=previous_hash,
            )

            entry = CertificateAuditLog(
                id=entry_id,
                application=application,
                application_reference=app_ref,
                applicant_name=applicant_name or '',
                program_code=program_code or 'BSIT',
                document=document,
                certificate_reference=cert_ref,
                certificate_title=cert_title[:255],
                credential_id=str(credential_id or '')[:120],
                subject_match=subject_match,
                curriculum_code=str(curriculum_code or '')[:50],
                user=resolved_user,
                user_id_snapshot=resolved_user_id,
                actor_email=actor_email[:255],
                actor_name=actor_name[:255],
                actor_role=actor_role[:30],
                action=action,
                timestamp=ts,
                rationale=cleaned_rationale,
                cvs_score=normalized_cvs_score,
                cvs_breakdown=norm_breakdown,
                previous_state=norm_prev,
                new_state=norm_new,
                metadata=norm_meta,
                previous_hash=previous_hash,
                entry_hash=entry_hash,
            )
            entry.save()
            return entry

    def log_certificate_upload(self, *, user, application, document, rationale=None):
        actor_label = getattr(user, 'full_name', '') or getattr(user, 'email', '') or 'Applicant'
        sha_prefix = (document.file_sha256 or '')[:16]
        text = rationale or (
            f"Certificate '{document.file_name}' uploaded by {actor_label} "
            f"({document.file_size} bytes, SHA-256: {sha_prefix}...)."
        )
        return self.log_action(
            action=ACTION_CERTIFICATE_UPLOADED,
            rationale=text,
            user=user,
            application=application,
            document=document,
            certificate_reference=str(document.id),
            certificate_title=document.file_name,
            new_state={'file_name': document.file_name, 'file_sha256': document.file_sha256},
            metadata={'mime_type': document.mime_type, 'file_size': document.file_size},
        )

    def log_certificate_extraction(
        self,
        *,
        user=None,
        application,
        document=None,
        certificate_reference='',
        certificate_title='',
        credential_id='',
        metadata=None,
        rationale='',
    ):
        meta = metadata or {}
        title = certificate_title or meta.get('title') or (document.file_name if document else 'Certificate')
        cred = credential_id or meta.get('credential_id', '')
        engine = meta.get('ai_engine', 'PyMuPDF Vector + Gemini Vision')
        confidence = meta.get('ai_confidence', 95.0)
        hours = meta.get('guided_hours', 0)
        text = rationale or (
            f"Extracted certificate '{title}' (Credential ID: {cred or 'N/A'}, Issuer: {meta.get('issuer', 'N/A')}, "
            f"{hours} guided hours) via {engine} with {confidence}% confidence."
        )
        return self.log_action(
            action=ACTION_CERTIFICATE_EXTRACTION,
            rationale=text,
            user=user,
            application=application,
            document=document,
            certificate_reference=certificate_reference or (str(document.id) if document else ''),
            certificate_title=title,
            credential_id=cred,
            new_state={
                'title': title,
                'issuer': meta.get('issuer', ''),
                'credential_id': cred,
                'guided_hours': hours,
                'skills': meta.get('skills', []),
            },
            metadata=meta,
        )

    def log_cvs_score(
        self,
        *,
        user=None,
        application,
        document=None,
        certificate_reference='',
        certificate_title='',
        credential_id='',
        curriculum_code='',
        cvs_score=0,
        cvs_breakdown=None,
        rationale='',
    ):
        breakdown = cvs_breakdown or {}
        total = cvs_score if cvs_score is not None else breakdown.get('total_cvs_score', 0)
        grade_eq = breakdown.get('grade_equivalent', '')
        recommendation = breakdown.get('ched_recommendation', '')
        text = rationale or (
            f"CVS scored {total}/100 ({grade_eq}). Dimensions: "
            f"Authenticity {breakdown.get('authenticity_score', 0)}/{breakdown.get('authenticity_max', 20)}, "
            f"Curriculum Relevance {breakdown.get('curriculum_relevance_score', 0)}/{breakdown.get('curriculum_relevance_max', 30)}, "
            f"Rigor & Hours {breakdown.get('rigor_hours_score', 0)}/{breakdown.get('rigor_hours_max', 25)}, "
            f"Issuer Tier {breakdown.get('issuer_tier_score', 0)}/{breakdown.get('issuer_tier_max', 15)}, "
            f"Unit Valuation {breakdown.get('unit_valuation_score', 0)}/{breakdown.get('unit_valuation_max', 10)}. "
            f"{recommendation}"
        ).strip()
        return self.log_action(
            action=ACTION_CVS_SCORED,
            rationale=text,
            user=user,
            application=application,
            document=document,
            certificate_reference=certificate_reference or (str(document.id) if document else ''),
            certificate_title=certificate_title,
            credential_id=credential_id,
            curriculum_code=curriculum_code,
            cvs_score=total,
            cvs_breakdown=breakdown,
            new_state={'total_cvs_score': total, 'grade_equivalent': grade_eq},
        )

    def log_evaluator_decision(
        self,
        *,
        user,
        application,
        action,
        curriculum_code='',
        subject_match=None,
        document=None,
        certificate_reference='',
        certificate_title='',
        credential_id='',
        cvs_score=None,
        previous_state=None,
        new_state=None,
        rationale='',
        metadata=None,
    ):
        return self.log_action(
            action=action,
            rationale=rationale,
            user=user,
            application=application,
            document=document,
            certificate_reference=certificate_reference,
            certificate_title=certificate_title,
            credential_id=credential_id,
            subject_match=subject_match,
            curriculum_code=curriculum_code,
            cvs_score=cvs_score,
            previous_state=previous_state,
            new_state=new_state,
            metadata=metadata,
        )

    def log_uat_feedback(
        self,
        *,
        user,
        application=None,
        sus_score,
        turnaround_seconds,
        baseline_seconds=180.0,
        comments='',
        metadata=None,
    ):
        reduction = max(0.0, ((float(baseline_seconds) - float(turnaround_seconds)) / float(baseline_seconds)) * 100.0) if baseline_seconds else 0.0
        rationale = (
            f"UAT feedback recorded: SUS={float(sus_score):.1f}/100 (target >=75.0), "
            f"screening turnaround={float(turnaround_seconds):.1f}s vs {float(baseline_seconds):.0f}s baseline "
            f"({reduction:.1f}% reduction). {comments}".strip()
        )
        return self.log_action(
            action=ACTION_UAT_FEEDBACK_RECORDED,
            rationale=rationale,
            user=user,
            application=application,
            new_state={
                'sus_score': float(sus_score),
                'turnaround_seconds': float(turnaround_seconds),
                'turnaround_reduction_pct': round(reduction, 1),
            },
            metadata=metadata or {},
        )

    def ensure_extraction_and_cvs_logged(self, *, application, cert_payload, user=None):
        """
        Ensure at least one extraction entry and one CVS score entry exist for the
        certificate payload on this application without duplicating identical initial logs.
        """
        cert_ref = str(cert_payload.get('document_id') or '')
        if not cert_ref:
            return

        app_ref = str(application.id)
        meta = cert_payload.get('metadata') or {}
        cvs = cert_payload.get('cvs_breakdown') or {}
        matches = cert_payload.get('subject_matches') or []
        target_code = matches[0].get('curriculum_code', '') if matches else ''
        doc = None
        if getattr(application, 'documents', None) is not None:
            try:
                uuid.UUID(cert_ref)
                doc = application.documents.filter(id=cert_ref).first()
            except (ValueError, TypeError):
                doc = None

        has_extraction = CertificateAuditLog.objects.filter(
            application_reference=app_ref,
            certificate_reference=cert_ref,
            action=ACTION_CERTIFICATE_EXTRACTION,
        ).exists()
        if not has_extraction:
            self.log_certificate_extraction(
                user=user,
                application=application,
                document=doc,
                certificate_reference=cert_ref,
                certificate_title=meta.get('title') or cert_payload.get('file_name', ''),
                credential_id=meta.get('credential_id', ''),
                metadata=meta,
            )

        has_cvs = CertificateAuditLog.objects.filter(
            application_reference=app_ref,
            certificate_reference=cert_ref,
            action=ACTION_CVS_SCORED,
        ).exists()
        if not has_cvs:
            self.log_cvs_score(
                user=user,
                application=application,
                document=doc,
                certificate_reference=cert_ref,
                certificate_title=meta.get('title') or cert_payload.get('file_name', ''),
                credential_id=meta.get('credential_id', ''),
                curriculum_code=target_code,
                cvs_score=cvs.get('total_cvs_score'),
                cvs_breakdown=cvs,
            )

    def get_application_audit_logs(self, application_id, action=None, certificate_reference=None):
        qs = CertificateAuditLog.objects.filter(application_reference=str(application_id))
        if action:
            qs = qs.filter(action=action)
        if certificate_reference:
            qs = qs.filter(certificate_reference=str(certificate_reference))
        return qs.order_by('timestamp', 'id')

    def query_audit_logs(
        self,
        *,
        application_id=None,
        action=None,
        user_id=None,
        search=None,
        date_from=None,
        date_to=None,
    ):
        qs = CertificateAuditLog.objects.all()
        if application_id:
            qs = qs.filter(application_reference=str(application_id))
        if action and action != 'all':
            qs = qs.filter(action=action)
        if user_id:
            qs = qs.filter(user_id_snapshot__icontains=str(user_id).strip())
        if search:
            term = str(search).strip()
            qs = qs.filter(
                Q(applicant_name__icontains=term)
                | Q(certificate_title__icontains=term)
                | Q(credential_id__icontains=term)
                | Q(curriculum_code__icontains=term)
                | Q(actor_name__icontains=term)
                | Q(actor_email__icontains=term)
                | Q(user_id_snapshot__icontains=term)
                | Q(rationale__icontains=term)
                | Q(application_reference__icontains=term)
            )
        if date_from:
            parsed = parse_datetime(date_from) or parse_date(date_from)
            if isinstance(parsed, datetime):
                qs = qs.filter(timestamp__gte=_normalize_timestamp(parsed))
            elif parsed is not None:
                qs = qs.filter(timestamp__date__gte=parsed)
        if date_to:
            parsed = parse_datetime(date_to) or parse_date(date_to)
            if isinstance(parsed, datetime):
                qs = qs.filter(timestamp__lte=_normalize_timestamp(parsed))
            elif parsed is not None:
                qs = qs.filter(timestamp__date__lte=parsed)
        return qs.order_by('timestamp', 'id')

    def verify_chain(self, entries=None):
        """
        Verify SHA-256 tamper-evidence across the global audit chain (when entries is None)
        or self-hash verification across a filtered subset.
        """
        is_full_chain = entries is None
        ordered = list(
            CertificateAuditLog.objects.all().order_by('timestamp', 'id')
            if is_full_chain
            else entries
        )

        broken_entries = []
        expected_prev = GENESIS_HASH
        latest_hash = GENESIS_HASH
        verified_count = 0

        for entry in ordered:
            recomputed = compute_entry_hash(
                entry_id=entry.id,
                application_reference=entry.application_reference,
                certificate_reference=entry.certificate_reference,
                user_id_snapshot=entry.user_id_snapshot,
                action=entry.action,
                timestamp=entry.timestamp,
                rationale=entry.rationale,
                cvs_score=entry.cvs_score,
                previous_state=entry.previous_state,
                new_state=entry.new_state,
                previous_hash=entry.previous_hash,
            )
            hash_matches = recomputed == entry.entry_hash
            prev_matches = (entry.previous_hash == expected_prev) if is_full_chain else True

            if hash_matches and prev_matches:
                verified_count += 1
            else:
                broken_entries.append({
                    'id': str(entry.id),
                    'hash_matches': hash_matches,
                    'previous_hash_matches': prev_matches,
                })

            expected_prev = entry.entry_hash
            latest_hash = entry.entry_hash

        return {
            'valid': len(broken_entries) == 0,
            'full_chain_checked': is_full_chain,
            'total_entries': len(ordered),
            'verified_entries': verified_count,
            'broken_entries': broken_entries,
            'latest_hash': latest_hash,
        }

    def get_uat_metrics(self):
        feedback_qs = UATFeedback.objects.all()
        count = feedback_qs.count()
        agg = feedback_qs.aggregate(
            avg_sus=Avg('sus_score'),
            avg_turnaround=Avg('turnaround_seconds'),
            avg_reduction=Avg('turnaround_reduction_pct'),
        )
        return {
            'recorded_sessions': count,
            'average_sus_score': round(agg['avg_sus'], 1) if agg['avg_sus'] is not None else None,
            'average_turnaround_seconds': round(agg['avg_turnaround'], 1) if agg['avg_turnaround'] is not None else None,
            'average_turnaround_reduction_pct': round(agg['avg_reduction'], 1) if agg['avg_reduction'] is not None else None,
            'target_sus_score': 75.0,
            'target_turnaround_reduction_pct': 70.0,
            'target_sample_size_n': 15,
        }

    def build_qa_export_data(
        self,
        *,
        application_id=None,
        action=None,
        user_id=None,
        search=None,
        date_from=None,
        date_to=None,
    ):
        filtered_qs = self.query_audit_logs(
            application_id=application_id,
            action=action,
            user_id=user_id,
            search=search,
            date_from=date_from,
            date_to=date_to,
        )
        entries = list(filtered_qs)
        global_chain = self.verify_chain()
        subset_chain = self.verify_chain(entries) if any([application_id, action and action != 'all', user_id, search, date_from, date_to]) else global_chain

        counts_by_action = {
            row['action']: row['count']
            for row in filtered_qs.values('action').annotate(count=Count('id'))
        }

        serialized_entries = [serialize_audit_entry(e) for e in entries]
        return {
            'exported_at': _format_timestamp(timezone.now()),
            'ched_standard': 'CHED CMO No. 25 Series of 2015 & CIT-U ETEEAP QA Audit Trail',
            'chain_verification': global_chain,
            'filtered_verification': subset_chain,
            'total_entries': len(serialized_entries),
            'action_counts': counts_by_action,
            'uat_metrics': self.get_uat_metrics(),
            'entries': serialized_entries,
        }

    def export_qa_csv(
        self,
        *,
        application_id=None,
        action=None,
        user_id=None,
        search=None,
        date_from=None,
        date_to=None,
    ):
        export_data = self.build_qa_export_data(
            application_id=application_id,
            action=action,
            user_id=user_id,
            search=search,
            date_from=date_from,
            date_to=date_to,
        )
        output = io.StringIO()
        writer = csv.writer(output)
        writer.writerow([
            'Entry ID',
            'Timestamp (UTC)',
            'Application ID',
            'Applicant Name',
            'Program Code',
            'Certificate Reference',
            'Certificate Title',
            'Credential ID',
            'User ID',
            'Actor Name',
            'Actor Email',
            'Actor Role',
            'Action',
            'Curriculum Code',
            'CVS Score',
            'Rationale',
            'Previous State',
            'New State',
            'Previous Hash',
            'Entry Hash',
            'Hash Verified',
        ])
        for row in export_data['entries']:
            writer.writerow([
                row['id'],
                row['timestamp'],
                row['application_id'],
                row['applicant_name'],
                row['program_code'],
                row['certificate_reference'],
                row['certificate_title'],
                row['credential_id'],
                row['user_id'],
                row['actor_name'],
                row['actor_email'],
                row['actor_role'],
                row['action'],
                row['curriculum_code'],
                '' if row['cvs_score'] is None else f"{row['cvs_score']:.1f}",
                row['rationale'],
                json.dumps(row['previous_state'], sort_keys=True),
                json.dumps(row['new_state'], sort_keys=True),
                row['previous_hash'],
                row['entry_hash'],
                'YES' if row['hash_verified'] else 'NO',
            ])
        return output.getvalue()


audit_log_service = AuditLogService()
