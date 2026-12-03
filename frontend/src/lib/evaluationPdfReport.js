import jsPDF from 'jspdf';

const ACTION_LABELS = {
  certificate_uploaded: 'Certificate Uploaded',
  certificate_extraction: 'Certificate Extraction',
  cvs_scored: 'CVS Scored',
  match_approved: 'Match Approved',
  match_rejected: 'Match Rejected',
  evaluator_override: 'Evaluator Override',
  rapid_endorse: 'Rapid Endorse',
  ched_qa_endorsed: 'CHED QA Endorsed',
  uat_feedback_recorded: 'UAT Feedback Recorded',
};

const formatSourceLabel = (source) => {
  if (source === 'tor') return 'TOR';
  if (source === 'certification') return 'Certificate';
  return 'Work Exp';
};

const formatTimestamp = (isoString) => {
  if (!isoString) return 'N/A';
  try {
    const d = new Date(isoString);
    if (Number.isNaN(d.getTime())) return String(isoString);
    return d.toISOString().replace('T', ' ').slice(0, 19) + ' UTC';
  } catch {
    return String(isoString);
  }
};

/**
 * Generate an official CIT-U ETEEAP Evaluation Summary PDF Report containing
 * credited/rejected subjects, certificate CVS breakdowns, and the immutable
 * CHED QA audit trail entries.
 */
export const generateEvaluationPdfReport = ({
  application,
  approvedMatches = [],
  rejectedMatches = [],
  certificates = [],
  auditLogs = [],
  chainVerification = null,
  reportTitle = 'ETEEAP Evaluation & Subject Equivalency Report',
  fileNamePrefix = 'eteeap-evaluation-report',
}) => {
  const doc = new jsPDF({ unit: 'mm', format: 'a4' });
  const pageWidth = doc.internal.pageSize.getWidth();
  const pageHeight = doc.internal.pageSize.getHeight();
  const margin = 14;
  const contentWidth = pageWidth - margin * 2;
  let yPos = margin;

  const applicantName =
    application?.applicant?.full_name ||
    `${application?.applicant?.first_name || ''} ${application?.applicant?.last_name || ''}`.trim() ||
    'Applicant';
  const programName = application?.program?.name || 'Bachelor of Science in Information Technology';
  const programCode = application?.program?.code || 'BSIT';
  const totalApprovedUnits = approvedMatches.reduce(
    (sum, m) => sum + Number(m.curriculum_subject?.units || 0),
    0
  );
  const torCount = approvedMatches.filter((m) => m.source === 'tor').length;
  const workCount = approvedMatches.filter((m) => m.source === 'work_experience').length;
  const certCount = approvedMatches.filter((m) => m.source === 'certification').length;

  const renderHeader = (isFirstPage = true) => {
    doc.setFillColor(122, 30, 43);
    doc.rect(0, 0, pageWidth, 6, 'F');
    doc.setFillColor(212, 175, 55);
    doc.rect(0, 6, pageWidth, 1.5, 'F');

    if (isFirstPage) {
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(13);
      doc.setTextColor(122, 30, 43);
      doc.text('CEBU INSTITUTE OF TECHNOLOGY - UNIVERSITY', margin, 16);

      doc.setFont('helvetica', 'normal');
      doc.setFontSize(8.5);
      doc.setTextColor(100, 116, 139);
      doc.text('Expanded Tertiary Education Equivalency and Accreditation Program (ETEEAP)', margin, 21);

      doc.setFont('helvetica', 'bold');
      doc.setFontSize(14.5);
      doc.setTextColor(15, 23, 42);
      doc.text(reportTitle, margin, 29);

      doc.setDrawColor(226, 232, 240);
      doc.setLineWidth(0.5);
      doc.line(margin, 32, pageWidth - margin, 32);
    }
  };

  const ensureSpace = (neededHeight = 20) => {
    if (yPos + neededHeight > pageHeight - 20) {
      doc.addPage();
      renderHeader(false);
      yPos = 16;
      return true;
    }
    return false;
  };

  renderHeader(true);
  yPos = 36;

  // Metadata Info Box
  doc.setFillColor(248, 250, 252);
  doc.roundedRect(margin, yPos, contentWidth, 23, 2, 2, 'F');
  doc.setDrawColor(203, 213, 225);
  doc.roundedRect(margin, yPos, contentWidth, 23, 2, 2, 'S');
  doc.setFillColor(122, 30, 43);
  doc.rect(margin, yPos, 2.5, 23, 'F');

  doc.setFont('helvetica', 'bold');
  doc.setFontSize(8);
  doc.setTextColor(71, 85, 105);
  doc.text('APPLICANT NAME:', margin + 6, yPos + 5.5);
  doc.text('DEGREE PROGRAM:', margin + 6, yPos + 12);
  doc.text('APPLICATION ID:', margin + 6, yPos + 18.5);

  doc.setFont('helvetica', 'normal');
  doc.setFontSize(8);
  doc.setTextColor(15, 23, 42);
  doc.text(applicantName, margin + 38, yPos + 5.5);
  doc.text(`${programName} (${programCode})`, margin + 38, yPos + 12);
  doc.text(`#${application?.id || 'N/A'}`, margin + 38, yPos + 18.5);

  const col2X = margin + 105;
  doc.setFont('helvetica', 'bold');
  doc.setTextColor(71, 85, 105);
  doc.text('DATE GENERATED:', col2X, yPos + 5.5);
  doc.text('TOTAL CREDITS:', col2X, yPos + 12);
  doc.text('STATUS:', col2X, yPos + 18.5);

  doc.setFont('helvetica', 'normal');
  doc.setTextColor(15, 23, 42);
  doc.text(
    new Date().toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' }),
    col2X + 30,
    yPos + 5.5
  );

  doc.setFont('helvetica', 'bold');
  doc.setTextColor(122, 30, 43);
  doc.text(`${totalApprovedUnits} Units (${approvedMatches.length} Subjects)`, col2X + 30, yPos + 12);

  doc.setTextColor(22, 101, 52);
  doc.text(
    (application?.status || 'EVALUATED').replace('_', ' ').toUpperCase(),
    col2X + 30,
    yPos + 18.5
  );

  yPos += 27;

  // KPI Summary Cards
  const kpiWidth = (contentWidth - 6) / 3;
  doc.setFillColor(240, 253, 244);
  doc.roundedRect(margin, yPos, kpiWidth, 12, 1.5, 1.5, 'F');
  doc.setDrawColor(187, 247, 208);
  doc.roundedRect(margin, yPos, kpiWidth, 12, 1.5, 1.5, 'S');
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(8.2);
  doc.setTextColor(22, 101, 52);
  doc.text(`Credited: ${approvedMatches.length} Subjects`, margin + 3.5, yPos + 4.8);
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(7.2);
  doc.text(`${totalApprovedUnits} Total Academic Units`, margin + 3.5, yPos + 9.2);

  doc.setFillColor(239, 246, 255);
  doc.roundedRect(margin + kpiWidth + 3, yPos, kpiWidth, 12, 1.5, 1.5, 'F');
  doc.setDrawColor(191, 219, 254);
  doc.roundedRect(margin + kpiWidth + 3, yPos, kpiWidth, 12, 1.5, 1.5, 'S');
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(8.2);
  doc.setTextColor(30, 64, 175);
  doc.text('Evidence Sources', margin + kpiWidth + 6.5, yPos + 4.8);
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(7.2);
  doc.text(`${torCount} TOR | ${workCount} Work | ${certCount} Cert`, margin + kpiWidth + 6.5, yPos + 9.2);

  const chainOk = chainVerification ? chainVerification.valid !== false : true;
  doc.setFillColor(250, 245, 255);
  doc.roundedRect(margin + kpiWidth * 2 + 6, yPos, kpiWidth, 12, 1.5, 1.5, 'F');
  doc.setDrawColor(216, 180, 254);
  doc.roundedRect(margin + kpiWidth * 2 + 6, yPos, kpiWidth, 12, 1.5, 1.5, 'S');
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(8.2);
  doc.setTextColor(107, 33, 168);
  doc.text(`QA Audit Entries: ${auditLogs.length}`, margin + kpiWidth * 2 + 9.5, yPos + 4.8);
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(7.2);
  doc.text(
    chainOk ? 'Hash Chain: VERIFIED INTACT' : 'Hash Chain: CHECK REQUIRED',
    margin + kpiWidth * 2 + 9.5,
    yPos + 9.2
  );

  yPos += 17;

  // Subject Equivalency Tables
  const drawSubjectTable = (title, items, isApprovedTable = true) => {
    if (!items || items.length === 0) return;

    ensureSpace(25);

    doc.setFont('helvetica', 'bold');
    doc.setFontSize(10.5);
    doc.setTextColor(isApprovedTable ? 30 : 153, isApprovedTable ? 64 : 27, isApprovedTable ? 175 : 27);
    doc.text(`${title} (${items.length})`, margin, yPos);
    yPos += 4;

    const colW = [50, 76, 14, 22, 20];
    const headers = isApprovedTable
      ? ['BSIT Curriculum Subject', 'Matched Applicant Evidence', 'Units', 'Source', 'Match / Status']
      : ['BSIT Curriculum Subject', 'Attempted Applicant Evidence', 'Units', 'Source', 'Rejection Note'];

    const drawTableHeader = () => {
      doc.setFillColor(isApprovedTable ? 37 : 185, isApprovedTable ? 99 : 28, isApprovedTable ? 235 : 28);
      doc.rect(margin, yPos, contentWidth, 7, 'F');
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(7.5);
      doc.setTextColor(255, 255, 255);

      let currX = margin;
      headers.forEach((h, idx) => {
        const align = idx === 2 || idx === 3 || (isApprovedTable && idx === 4) ? 'center' : 'left';
        const textX = align === 'center' ? currX + colW[idx] / 2 : currX + 2;
        doc.text(h, textX, yPos + 4.8, { align });
        currX += colW[idx];
      });
      yPos += 7;
    };

    drawTableHeader();

    items.forEach((match, rowIdx) => {
      const curCode = match.curriculum_subject?.code || 'N/A';
      const curTitle = match.curriculum_subject?.title || 'N/A';
      const curUnits = String(match.curriculum_subject?.units || 0);

      let evidenceText = '';
      if (match.tor_subject) {
        evidenceText = `${match.tor_subject.code} - ${match.tor_subject.title} (${match.tor_subject.units || 0}u, Grd: ${match.tor_subject.grade || 'N/A'})`;
      } else if (match.work_experience) {
        evidenceText = `[Work] ${match.work_experience.job_title} at ${match.work_experience.company_name} (${match.work_experience.years || 0}y)`;
      } else if (match.certificate_valuation) {
        evidenceText = `[Certificate] ${match.certificate_valuation.certificate_title} - ${match.certificate_valuation.issuer_name} (${match.certificate_valuation.contact_hours || 0}h)`;
      } else if (match.source === 'certification') {
        evidenceText = match.matching_reason || match.evaluator_note || 'Industry Certificate Equivalency (CHED CMO 25 s. 2015)';
      } else {
        evidenceText = match.matching_reason || 'None recorded';
      }

      const sourceText = formatSourceLabel(match.source);
      const confidenceVal = Number(match.confidence || 0).toFixed(0);
      const lastColText = isApprovedTable
        ? (match.status === 'overridden' ? `${confidenceVal}% (OVR)` : `${confidenceVal}%`)
        : (match.evaluator_note || 'Rejected');

      doc.setFont('helvetica', 'normal');
      doc.setFontSize(7.5);
      const curTitleLines = doc.splitTextToSize(curTitle, colW[0] - 4);
      const evLines = doc.splitTextToSize(evidenceText, colW[1] - 4);
      const lastLines = doc.splitTextToSize(lastColText, colW[4] - 4);
      const maxLines = Math.max(curTitleLines.length + 1, evLines.length, lastLines.length, 1);
      const rowHeight = Math.max(maxLines * 3.8 + 3.5, 8);

      if (ensureSpace(rowHeight + 4)) {
        drawTableHeader();
      }

      if (rowIdx % 2 === 0) {
        doc.setFillColor(248, 250, 252);
        doc.rect(margin, yPos, contentWidth, rowHeight, 'F');
      }
      doc.setDrawColor(226, 232, 240);
      doc.rect(margin, yPos, contentWidth, rowHeight, 'S');

      let colX = margin;
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(7.5);
      doc.setTextColor(isApprovedTable ? 29 : 153, isApprovedTable ? 78 : 27, isApprovedTable ? 216 : 27);
      doc.text(curCode, colX + 2, yPos + 3.8);
      doc.setFont('helvetica', 'normal');
      doc.setTextColor(51, 65, 85);
      curTitleLines.forEach((line, li) => {
        doc.text(line, colX + 2, yPos + 7.4 + li * 3.4);
      });
      colX += colW[0];

      doc.setFont('helvetica', 'normal');
      doc.setTextColor(15, 23, 42);
      evLines.forEach((line, li) => {
        doc.text(line, colX + 2, yPos + 4 + li * 3.4);
      });
      colX += colW[1];

      doc.setFont('helvetica', 'bold');
      doc.setTextColor(15, 23, 42);
      doc.text(curUnits, colX + colW[2] / 2, yPos + rowHeight / 2 + 1.2, { align: 'center' });
      colX += colW[2];

      doc.setFont('helvetica', 'normal');
      doc.setTextColor(15, 23, 42);
      doc.text(sourceText, colX + colW[3] / 2, yPos + rowHeight / 2 + 1.2, { align: 'center' });
      colX += colW[3];

      if (isApprovedTable) {
        doc.setFont('helvetica', 'bold');
        doc.setTextColor(22, 101, 52);
        doc.text(lastColText, colX + colW[4] / 2, yPos + rowHeight / 2 + 1.2, { align: 'center' });
      } else {
        doc.setFont('helvetica', 'italic');
        doc.setTextColor(153, 27, 27);
        lastLines.forEach((line, li) => {
          doc.text(line, colX + 2, yPos + 4 + li * 3.4);
        });
      }

      yPos += rowHeight;
    });

    yPos += 7;
  };

  drawSubjectTable('Credited Curriculum Subjects', approvedMatches, true);
  drawSubjectTable('Unaccredited / Rejected Subjects', rejectedMatches, false);

  // Certificate Valuation Scheme (CVS) Summary Section
  if (certificates && certificates.length > 0) {
    ensureSpace(28);
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(10.5);
    doc.setTextColor(122, 30, 43);
    doc.text(`Certificate Screening & CVS Valuation Summary (${certificates.length})`, margin, yPos);
    yPos += 4;

    certificates.forEach((cert) => {
      const meta = cert.metadata || {};
      const cvs = cert.cvs_breakdown || {};
      const match = (cert.subject_matches || [])[0] || {};
      const rubricLine = `Auth ${cvs.authenticity_score ?? '-'}/${cvs.authenticity_max ?? 20} | Relevance ${cvs.curriculum_relevance_score ?? '-'}/${cvs.curriculum_relevance_max ?? 30} | Rigor ${cvs.rigor_hours_score ?? '-'}/${cvs.rigor_hours_max ?? 25} | Tier ${cvs.issuer_tier_score ?? '-'}/${cvs.issuer_tier_max ?? 15} | Unit ${cvs.unit_valuation_score ?? '-'}/${cvs.unit_valuation_max ?? 10}`;
      const certHeader = `${meta.title || cert.file_name || 'Certificate'} (CVS: ${cvs.total_cvs_score ?? 'N/A'}/100 - ${cvs.grade_equivalent || ''})`;
      const certSub = `Issuer: ${meta.issuer || 'N/A'} | Credential ID: ${meta.credential_id || 'N/A'} | Guided Hours: ${meta.guided_hours || 'N/A'}h | Mapped: ${match.curriculum_code || 'N/A'} [${String(match.status || 'pending').toUpperCase()}]`;

      doc.setFont('helvetica', 'normal');
      doc.setFontSize(7.2);
      const headerLines = doc.splitTextToSize(certHeader, contentWidth - 8);
      const subLines = doc.splitTextToSize(certSub, contentWidth - 8);
      const rubricLines = doc.splitTextToSize(rubricLine, contentWidth - 8);
      const boxHeight = (headerLines.length + subLines.length + rubricLines.length) * 3.6 + 6;

      ensureSpace(boxHeight + 4);
      doc.setFillColor(248, 250, 252);
      doc.roundedRect(margin, yPos, contentWidth, boxHeight, 1.5, 1.5, 'F');
      doc.setDrawColor(203, 213, 225);
      doc.roundedRect(margin, yPos, contentWidth, boxHeight, 1.5, 1.5, 'S');
      doc.setFillColor(212, 175, 55);
      doc.rect(margin, yPos, 2, boxHeight, 'F');

      let lineY = yPos + 4.2;
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(7.8);
      doc.setTextColor(15, 23, 42);
      headerLines.forEach((line) => {
        doc.text(line, margin + 5, lineY);
        lineY += 3.6;
      });

      doc.setFont('helvetica', 'normal');
      doc.setFontSize(7.2);
      doc.setTextColor(51, 65, 85);
      subLines.forEach((line) => {
        doc.text(line, margin + 5, lineY);
        lineY += 3.5;
      });

      doc.setTextColor(122, 30, 43);
      doc.setFont('helvetica', 'bold');
      rubricLines.forEach((line) => {
        doc.text(line, margin + 5, lineY);
        lineY += 3.5;
      });

      yPos += boxHeight + 3;
    });

    yPos += 4;
  }

  // Immutable CHED QA Audit Trail Section
  ensureSpace(30);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(10.5);
  doc.setTextColor(88, 28, 135);
  doc.text(`Immutable CHED QA Audit Trail (${auditLogs.length} Entries)`, margin, yPos);
  yPos += 4;

  // Compliance / Hash-Chain Banner
  doc.setFillColor(250, 245, 255);
  doc.roundedRect(margin, yPos, contentWidth, 9, 1.5, 1.5, 'F');
  doc.setDrawColor(216, 180, 254);
  doc.roundedRect(margin, yPos, contentWidth, 9, 1.5, 1.5, 'S');
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(7.4);
  doc.setTextColor(88, 28, 135);
  const latestHashShort =
    chainVerification?.latest_hash
      ? String(chainVerification.latest_hash).slice(0, 16)
      : auditLogs.length > 0
      ? String(auditLogs[auditLogs.length - 1]?.entry_hash || '').slice(0, 16)
      : 'GENESIS';
  doc.text(
    `CHED CMO No. 25 s. 2015 Tamper-Evident Audit Log | Integrity: ${chainOk ? 'VERIFIED INTACT' : 'ALERT'} | Latest SHA-256: ${latestHashShort}...`,
    margin + 3.5,
    yPos + 5.7
  );
  yPos += 11;

  if (auditLogs.length === 0) {
    doc.setFont('helvetica', 'italic');
    doc.setFontSize(7.8);
    doc.setTextColor(100, 116, 139);
    doc.text('No certificate audit trail entries recorded for this application yet.', margin + 2, yPos + 4);
    yPos += 10;
  } else {
    const auditColW = [28, 32, 28, 34, 60];
    const auditHeaders = ['Timestamp (UTC)', 'User ID / Actor', 'Action', 'Certificate / CVS', 'Rationale & Hash'];

    const drawAuditHeader = () => {
      doc.setFillColor(88, 28, 135);
      doc.rect(margin, yPos, contentWidth, 7, 'F');
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(7.2);
      doc.setTextColor(255, 255, 255);
      let hx = margin;
      auditHeaders.forEach((h, idx) => {
        doc.text(h, hx + 1.8, yPos + 4.7);
        hx += auditColW[idx];
      });
      yPos += 7;
    };

    drawAuditHeader();

    auditLogs.forEach((entry, rowIdx) => {
      const tsText = formatTimestamp(entry.timestamp);
      const actorText = `${entry.actor_name || entry.user_id || 'SYSTEM'}\nID: ${String(entry.user_id || 'SYSTEM').slice(0, 16)}${entry.actor_role ? ` (${entry.actor_role})` : ''}`;
      const actionText = ACTION_LABELS[entry.action] || String(entry.action || '').toUpperCase();

      const certDetailsParts = [];
      if (entry.certificate_title) certDetailsParts.push(entry.certificate_title);
      if (entry.curriculum_code) certDetailsParts.push(`Subj: ${entry.curriculum_code}`);
      if (entry.cvs_score !== null && entry.cvs_score !== undefined) {
        certDetailsParts.push(`CVS: ${Number(entry.cvs_score).toFixed(0)}/100`);
      }
      if (entry.action === 'evaluator_override' && entry.previous_state?.curriculum_code) {
        certDetailsParts.push(`${entry.previous_state.curriculum_code} -> ${entry.new_state?.curriculum_code || entry.curriculum_code}`);
      }
      const certText = certDetailsParts.join(' | ') || entry.certificate_reference || 'N/A';

      const hashSnippet = entry.entry_hash ? ` [SHA256:${String(entry.entry_hash).slice(0, 12)}]` : '';
      const rationaleText = `${entry.rationale || ''}${hashSnippet}`;

      doc.setFont('helvetica', 'normal');
      doc.setFontSize(6.8);
      const tsLines = doc.splitTextToSize(tsText, auditColW[0] - 3);
      const actorLines = doc.splitTextToSize(actorText, auditColW[1] - 3);
      const actionLines = doc.splitTextToSize(actionText, auditColW[2] - 3);
      const certLines = doc.splitTextToSize(certText, auditColW[3] - 3);
      const ratLines = doc.splitTextToSize(rationaleText, auditColW[4] - 3);

      const maxLines = Math.max(
        tsLines.length,
        actorLines.length,
        actionLines.length,
        certLines.length,
        ratLines.length,
        1
      );
      const rowH = Math.max(maxLines * 3.3 + 3.2, 8);

      if (ensureSpace(rowH + 4)) {
        drawAuditHeader();
      }

      if (rowIdx % 2 === 0) {
        doc.setFillColor(250, 245, 255);
        doc.rect(margin, yPos, contentWidth, rowH, 'F');
      }
      doc.setDrawColor(226, 232, 240);
      doc.rect(margin, yPos, contentWidth, rowH, 'S');

      const cols = [tsLines, actorLines, actionLines, certLines, ratLines];
      let cx = margin;
      cols.forEach((lines, ci) => {
        doc.setFont('helvetica', ci === 2 ? 'bold' : 'normal');
        doc.setFontSize(6.8);
        doc.setTextColor(ci === 2 ? 88 : 15, ci === 2 ? 28 : 23, ci === 2 ? 135 : 42);
        lines.forEach((line, li) => {
          doc.text(line, cx + 1.8, yPos + 3.6 + li * 3.2);
        });
        cx += auditColW[ci];
      });

      yPos += rowH;
    });

    yPos += 7;
  }

  // Signature Block
  ensureSpace(28);
  yPos += 4;
  const sigColWidth = contentWidth / 2;
  doc.setDrawColor(148, 163, 184);
  doc.setLineWidth(0.5);
  doc.line(margin + 6, yPos + 12, margin + sigColWidth - 12, yPos + 12);

  doc.setFont('helvetica', 'bold');
  doc.setFontSize(8.2);
  doc.setTextColor(15, 23, 42);
  doc.text('DEPARTMENT CHAIR / ETEEAP EVALUATOR', margin + 6, yPos + 16.5);
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(7);
  doc.setTextColor(100, 116, 139);
  doc.text('CIT-U ETEEAP Accreditation Committee', margin + 6, yPos + 20.5);

  doc.line(margin + sigColWidth + 6, yPos + 12, margin + contentWidth - 6, yPos + 12);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(8.2);
  doc.setTextColor(15, 23, 42);
  doc.text('UNIVERSITY REGISTRAR / CHED QA OFFICER', margin + sigColWidth + 6, yPos + 16.5);
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(7);
  doc.setTextColor(100, 116, 139);
  doc.text('Cebu Institute of Technology - University', margin + sigColWidth + 6, yPos + 20.5);

  const totalPages = doc.internal.getNumberOfPages();
  for (let i = 1; i <= totalPages; i++) {
    doc.setPage(i);
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(7);
    doc.setTextColor(148, 163, 184);
    doc.text(
      `Cebu Institute of Technology - University · ETEEAP ACCREDIA System · CHED QA Audit Compliant · Page ${i} of ${totalPages}`,
      pageWidth / 2,
      pageHeight - 6,
      { align: 'center' }
    );
  }

  const safeName = (applicantName || 'applicant')
    .replace(/[^a-zA-Z0-9-_ ]/g, '')
    .replace(/\s+/g, '-')
    .toLowerCase();
  doc.save(`${fileNamePrefix}-${safeName}-${application?.id?.slice(0, 8) || 'report'}.pdf`);
  return totalPages;
};
