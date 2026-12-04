import React, { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import { Navbar } from '../components/Navbar';
import { DocumentPreviewModal } from '../components/DocumentPreviewModal';
import { CertificateInspectionDrawer } from '../components/CertificateInspectionDrawer';
import { CertificateValuationPanel } from '../components/CertificateValuationPanel';
import { Button } from '../components/ui/button';
import { Card } from '../components/ui/card';
import { Badge } from '../components/ui/badge';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../components/ui/tabs';
import { Textarea } from '../components/ui/textarea';
import { Input } from '../components/ui/input';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '../components/ui/dialog';
import { applicationApi, subjectMatchApi, predictionApi, programApi, certificateApi, documentApi } from '../lib/api';
import { CERTIFICATE_RUBRIC_PREVIEW } from '../lib/certificateRubricPreview';
import { generateEvaluationPdfReport } from '../lib/evaluationPdfReport';
import { useAuth } from '../lib/auth-context';
import {
  ArrowLeft, Loader2, FileText, Briefcase, CheckCircle2, XCircle,
  AlertCircle, BookOpen, User, Calendar, MapPin, Phone, Sparkles, Flag, Eye, Download, Pencil, Trash2,
  Clock, ChevronDown, ChevronRight, Check, Search, Filter, Award, AlertTriangle, RotateCcw
} from 'lucide-react';
import { toast } from 'sonner';

// Helper to group BSIT Curriculum subjects by Academic Year and Semester
export const groupCurriculumByYearAndSem = (curriculumList = []) => {
  const groups = {};

  const yearNames = { 1: '1st Year', 2: '2nd Year', 3: '3rd Year', 4: '4th Year' };
  const semNames = { 1: '1st Semester', 2: '2nd Semester', 3: 'Summer Term' };

  (curriculumList || []).forEach((subject) => {
    const year = Number(subject.year) || 1;
    const sem = Number(subject.semester) || 1;
    const key = `y${year}_s${sem}`;
    const yearLabel = yearNames[year] || `Year ${year}`;
    const semLabel = semNames[sem] || `Semester ${sem}`;
    const title = `${yearLabel} · ${semLabel}`;
    const sortOrder = year * 10 + sem;

    if (!groups[key]) {
      groups[key] = {
        key,
        year,
        sem,
        yearLabel,
        semLabel,
        title,
        sortOrder,
        subjects: [],
      };
    }
    groups[key].subjects.push(subject);
  });

  return Object.values(groups).sort((a, b) => a.sortOrder - b.sortOrder);
};

export const EvaluatorReviewPage = () => {
  const { id } = useParams();
  const navigate = useNavigate();
  const { user } = useAuth();
  const isEvaluator = user?.role === 'evaluator';
  const [application, setApplication] = useState(null);
  const [matches, setMatches] = useState([]);
  const [prediction, setPrediction] = useState(null);
  const [selectedRubricDocumentId, setSelectedRubricDocumentId] = useState('');
  const [certificateRubricAssessments, setCertificateRubricAssessments] = useState({});
  const [certificateRubricDirty, setCertificateRubricDirty] = useState({});
  const [rubricLoadingDocumentId, setRubricLoadingDocumentId] = useState('');
  const [rubricSaving, setRubricSaving] = useState(false);
  const [curriculum, setCurriculum] = useState([]);
  const curriculumRef = useRef(curriculum);
  const [torSubjects, setTorSubjects] = useState([]);
  const [appSummary, setAppSummary] = useState(null);
  const appSummaryRef = useRef(appSummary);
  const [summaryOpen, setSummaryOpen] = useState(false);
  const [summaryLoading, setSummaryLoading] = useState(false);
  const [loading, setLoading] = useState(true);
  const [evaluatorNote, setEvaluatorNote] = useState('');
  const [actioning, setActioning] = useState(false);
  const [previewDoc, setPreviewDoc] = useState(null);
  const [previewFocus, setPreviewFocus] = useState(null);
  const [torEvidenceMatch, setTorEvidenceMatch] = useState(null);
  const [rejectDialogOpen, setRejectDialogOpen] = useState(false);
  const [rejectReason, setRejectReason] = useState('');
  const [rejectMatchId, setRejectMatchId] = useState(null);
  const [removeMatchId, setRemoveMatchId] = useState(null);
  const [browseModalTarget, setBrowseModalTarget] = useState(null);
  const [finalizationComplete, setFinalizationComplete] = useState(false);
  const [showFullReview, setShowFullReview] = useState(false);
  const [workCreditTarget, setWorkCreditTarget] = useState({ workId: '', curriculumId: '' });
  const [approvingMatchId, setApprovingMatchId] = useState(null);
  const [scanSummary, setScanSummary] = useState(null);

  // Modern Confirmation Popups (replaces native window.confirm)
  const [finalizeDialogOpen, setFinalizeDialogOpen] = useState(false);
  const [rejectAppDialogOpen, setRejectAppDialogOpen] = useState(false);
  const [reopenDialogOpen, setReopenDialogOpen] = useState(false);

  // Accordion state for Year/Semester dropdown groups
  const [expandedTerms, setExpandedTerms] = useState({});
  // Disregard unmatched TOR subject
  const [disregardDialogOpen, setDisregardDialogOpen] = useState(false);
  const [disregardSubject, setDisregardSubject] = useState(null);
  const [disregardReason, setDisregardReason] = useState('');
  const [disregarding, setDisregarding] = useState(false);
  const [auditLogs, setAuditLogs] = useState([]);
  const [auditChainStatus, setAuditChainStatus] = useState(null);
  const [certificates, setCertificates] = useState([]);
  const [certDrawerOpen, setCertDrawerOpen] = useState(false);

  const downloadApprovedAsPDF = async () => {
    try {
      const approved = matches.filter(m => ['approved', 'overridden'].includes(m.status));
      const rejected = matches.filter(m => m.status === 'rejected');

      let latestLogs = auditLogs;
      let latestChain = auditChainStatus;
      let latestCerts = certificates;
      try {
        const [auditResp, valResp] = await Promise.all([
          certificateApi.getAuditLogs(id),
          certificateApi.getValuation(id).catch(() => ({ data: null })),
        ]);
        if (auditResp?.data?.audit_logs) {
          latestLogs = auditResp.data.audit_logs;
          latestChain = auditResp.data.chain_verification || latestChain;
          setAuditLogs(latestLogs);
          setAuditChainStatus(latestChain);
        }
        if (valResp?.data?.certificates) {
          latestCerts = valResp.data.certificates;
          setCertificates(latestCerts);
        }
      } catch {
        // use cached state if offline
      }

      if (approved.length === 0 && rejected.length === 0 && latestLogs.length === 0 && latestCerts.length === 0) {
        toast.error('No accreditation records to export');
        return;
      }

      generateEvaluationPdfReport({
        application,
        approvedMatches: approved,
        rejectedMatches: rejected,
        certificates: latestCerts,
        auditLogs: latestLogs,
        chainVerification: latestChain,
        reportTitle: 'Official Subject Accreditation & Equivalency Report',
        fileNamePrefix: 'ETEEAP_Accreditation',
      });
      toast.success('Official PDF Report downloaded successfully!');
    } catch (err) {
      console.error('PDF Export error:', err);
      toast.error('Failed to generate PDF: ' + err.message);
    }
  };

  const openDocumentPreview = (doc, focusSubject = null) => {
    setPreviewDoc(doc);
    setPreviewFocus(focusSubject);
  };

  const getCertificateEvidenceDocument = (valuation) => (
    application?.documents?.find(
      (doc) => String(doc.id) === String(valuation?.document)
    )
  );

  const buildTorEvidence = (match, documents) => {
    const torDocs = (documents || []).filter((d) => d.document_type === 'tor');
    const normalize = (val) => (val || '').toString().toUpperCase().replace(/\s|-/g, '');
    const targetCode = normalize(match?.tor_subject?.code);
    const targetTitle = (match?.tor_subject?.title || '').toLowerCase().trim();
    const evidence = [];

    const parseExtractedSubjects = (doc) => {
      if (!doc?.extracted_text) return [];
      try {
        const parsed = JSON.parse(doc.extracted_text);
        if (Array.isArray(parsed)) return parsed;
        return [];
      } catch {
        return [];
      }
    };

    for (const doc of torDocs) {
      const rows = parseExtractedSubjects(doc);
      let subjectEvidence = null;

      for (const row of rows) {
        const codeMatch = targetCode && normalize(row?.code) === targetCode;
        const rowTitle = (row?.title || '').toLowerCase().trim();
        const titleMatch = !!targetTitle && !!rowTitle && (rowTitle.includes(targetTitle) || targetTitle.includes(rowTitle));
        if (codeMatch || titleMatch) {
          subjectEvidence = row;
          break;
        }
      }

      if (subjectEvidence) {
        evidence.push({ doc, subjectEvidence });
      }
    }

    if (evidence.length === 0 && torDocs.length > 0) {
      return torDocs.map((doc) => ({ doc, subjectEvidence: null }));
    }

    return evidence;
  };

  const getDetailedTorMatchExplanation = (evidenceItem) => {
    if (!evidenceItem) return [];
    const { match, evidence } = evidenceItem;
    const details = [];

    const confidence = Number(match?.confidence || 0);
    const torCode = match?.tor_subject?.code || 'N/A';
    const torTitle = match?.tor_subject?.title || 'N/A';
    const curCode = match?.curriculum_subject?.code || 'N/A';
    const curTitle = match?.curriculum_subject?.title || 'N/A';

    const normalizedTorCode = (torCode || '').toUpperCase().replace(/\s|-/g, '');
    const normalizedCurCode = (curCode || '').toUpperCase().replace(/\s|-/g, '');
    const isCodeMatch = normalizedTorCode && normalizedCurCode && normalizedTorCode === normalizedCurCode;

    if (isCodeMatch) {
      details.push(`Exact subject code match: Applicant course "${torCode}" matches curriculum course code "${curCode}".`);
    } else {
      details.push(`Subject title match: Applicant course "${torTitle}" aligns with curriculum course "${curTitle}".`);
    }

    details.push(`Calculated AI matching confidence: ${confidence.toFixed(0)}%.`);

    const extractedHits = (evidence || []).filter(e => !!e.subjectEvidence).length;
    if (match?.matching_reason) {
      details.push(`AI rationale: ${match.matching_reason}`);
    }
    if (extractedHits > 0) {
      details.push(`Verification: This subject was found in ${extractedHits} extracted TOR row(s) from uploaded document proof.`);
    }
    if (match?.tor_subject?.grade) {
      details.push(`Applicant grade evidence: ${match.tor_subject.grade}.`);
    }

    return details;
  };

  useEffect(() => {
    curriculumRef.current = curriculum;
  }, [curriculum]);

  useEffect(() => {
    appSummaryRef.current = appSummary;
  }, [appSummary]);

  const loadData = useCallback(async (forceReloadAll = false) => {
    let loadedApplication = null;
    let loadedMatches = [];
    try {
      const [appResp, matchesResp, predResp, auditResp] = await Promise.all([
        applicationApi.get(id),
        subjectMatchApi.list(id),
        predictionApi.get(id).catch(() => ({ data: null })),
        certificateApi.getAuditLogs(id).catch(() => ({ data: null })),
      ]);
      setApplication(appResp.data);
      setMatches(matchesResp.data || []);
      setAuditLogs(auditResp?.data?.audit_logs || []);
      setAuditChainStatus(auditResp?.data?.chain_verification || null);
      if ((appResp.data?.documents || []).some(d => d.document_type === 'certificate') || (auditResp?.data?.audit_logs || []).length > 0) {
        certificateApi.getValuation(id).then((valResp) => {
          setCertificates(valResp?.data?.certificates || []);
        }).catch(() => {});
      }
      loadedApplication = appResp.data;
      loadedMatches = matchesResp.data || [];
      setPrediction(predResp.data);
      setTorSubjects(appResp.data.tor_subjects || []);
      setEvaluatorNote(appResp.data.evaluator_note || '');
      setFinalizationComplete(appResp.data.status === 'finalized' || appResp.data.status === 'rejected');
      
      // Load curriculum once on initial page load (curriculum is static)
      if (forceReloadAll || curriculumRef.current.length === 0) {
        if (appResp.data && appResp.data.program && appResp.data.program.id) {
          try {
            const curResp = await programApi.curriculum(appResp.data.program.id);
            const loadedCurriculum = curResp.data || [];
            curriculumRef.current = loadedCurriculum;
            setCurriculum(loadedCurriculum);
          } catch (e) {
            curriculumRef.current = [];
            setCurriculum([]);
          }
        }
      }

      // Load AI summary once on initial page load (prevents repeated 5s Gemini API calls on every action!)
      if (forceReloadAll || !appSummaryRef.current) {
        try {
          const sumResp = await applicationApi.summary(id);
          const loadedSummary = sumResp.data || null;
          appSummaryRef.current = loadedSummary;
          setAppSummary(loadedSummary);
        } catch (e) {
          // ignore summary errors
        }
      }
    } catch (err) {
      toast.error('Failed to load application');
    }
    setLoading(false);
    return { application: loadedApplication, matches: loadedMatches };
  }, [id]);

  useEffect(() => {
    loadData();
  }, [loadData]);

  useEffect(() => {
    const certificateDocuments = (application?.documents || []).filter(
      document => document.document_type === 'certificate'
    );
    setSelectedRubricDocumentId(current => {
      if (certificateDocuments.some(document => String(document.id) === current)) {
        return current;
      }
      return certificateDocuments.length ? String(certificateDocuments[0].id) : '';
    });
  }, [application?.documents]);

  useEffect(() => {
    if (!selectedRubricDocumentId
      || Object.prototype.hasOwnProperty.call(certificateRubricAssessments, selectedRubricDocumentId)) {
      return undefined;
    }

    let active = true;
    setRubricLoadingDocumentId(selectedRubricDocumentId);
    documentApi.getCertificateRubric(selectedRubricDocumentId)
      .then(response => {
        if (active) {
          setCertificateRubricAssessments(previous => ({
            ...previous,
            [selectedRubricDocumentId]: {
              ratings: response.data.ratings || {},
              notes: response.data.notes || '',
            },
          }));
        }
      })
      .catch(error => {
        if (active) {
          toast.error(error.response?.data?.detail || 'Failed to load saved certificate rubric');
        }
      })
      .finally(() => {
        if (active) setRubricLoadingDocumentId('');
      });

    return () => {
      active = false;
    };
  }, [selectedRubricDocumentId, certificateRubricAssessments]);

  const handleApproveMatch = async (matchId) => {
    if (approvingMatchId) return;
    setApprovingMatchId(matchId);

    const previousMatches = [...matches];
    const targetMatch = matches.find(m => m.id === matchId);
    const targetTorId = targetMatch?.tor_subject?.id || targetMatch?.tor_subject_id;
    const targetCurId = targetMatch?.curriculum_subject?.id || targetMatch?.curriculum_subject_id;

    // Instant Optimistic Update (0ms delay!)
    setMatches(prev => prev.map(m => {
      if (m.id === matchId) {
        return { ...m, status: 'approved' };
      }
      // Rule: 1 subject must only match to 1 Subject only - remove conflicting pending matches
      if (targetMatch) {
        const mTorId = m.tor_subject?.id || m.tor_subject_id;
        const mCurId = m.curriculum_subject?.id || m.curriculum_subject_id;

        if (targetTorId && mTorId === targetTorId && m.status === 'pending') {
          return null;
        }
        if (targetCurId && mCurId === targetCurId && m.status === 'pending') {
          return null;
        }
      }
      return m;
    }).filter(Boolean));

    try {
      const resp = await subjectMatchApi.approve(matchId, '');
      toast.success('Subject match approved');
      if (resp?.data) {
        setMatches(prev => prev.map(m => m.id === matchId ? resp.data : m));
      }
    } catch (err) {
      setMatches(previousMatches);
      toast.error(err.response?.data?.error || 'Failed to approve match');
    } finally {
      setApprovingMatchId(null);
    }
  };

  const handleRejectMatch = (matchId) => {
    setRejectMatchId(matchId);
    setRejectReason('');
    setRejectDialogOpen(true);
  };

  const submitRejectMatch = async () => {
    if (!rejectMatchId) return;
    const trimmedReason = rejectReason.trim() || 'Rejected by evaluator';
    const targetMatchId = rejectMatchId;
    const previousMatches = [...matches];

    // Close modal instantly so user doesn't wait
    setRejectDialogOpen(false);
    setRejectMatchId(null);
    setRejectReason('');

    // Instant Optimistic Update (0ms delay!)
    setMatches(prev => prev.map(m => {
      if (m.id === targetMatchId) {
        return { ...m, status: 'rejected', evaluator_note: trimmedReason };
      }
      return m;
    }));

    try {
      const resp = await subjectMatchApi.reject(targetMatchId, trimmedReason);
      toast.success('Subject match rejected');
      if (resp?.data) {
        setMatches(prev => prev.map(m => m.id === targetMatchId ? resp.data : m));
      }
    } catch (err) {
      setMatches(previousMatches);
      toast.error(err.response?.data?.error || 'Failed to reject match');
    }
  };

  const handleDisregardUnmatched = (subject) => {
    setDisregardSubject(subject);
    setDisregardReason('');
    setDisregardDialogOpen(true);
  };

  const submitDisregard = async () => {
    if (!disregardSubject) return;
    const subjectToDisregard = disregardSubject;
    const note = disregardReason.trim() || 'Disregarded — not applicable to any BSIT curriculum subject';
    
    // Close modal instantly
    setDisregardDialogOpen(false);
    setDisregardSubject(null);
    setDisregardReason('');

    // Instant Optimistic Update
    const tempId = 'temp-disregard-' + Date.now();
    const optimisticMatch = {
      id: tempId,
      tor_subject: subjectToDisregard,
      tor_subject_id: subjectToDisregard.id,
      curriculum_subject: null,
      source: 'tor',
      status: 'rejected',
      evaluator_note: note,
      confidence: 0
    };
    setMatches(prev => [...prev.filter(m => m.tor_subject_id !== subjectToDisregard.id || m.status !== 'pending'), optimisticMatch]);

    try {
      const resp = await subjectMatchApi.disregardTorSubject(
        id,
        subjectToDisregard.id,
        note
      );
      toast.success(`"${subjectToDisregard.code}" disregarded and moved to Rejected Subjects`);
      if (resp?.data) {
        setMatches(prev => prev.map(m => m.id === tempId ? resp.data : m));
      }
    } catch (err) {
      setMatches(prev => prev.filter(m => m.id !== tempId));
      toast.error(err.response?.data?.error || 'Failed to disregard subject');
    }
  };

  const handleRemoveMatch = async () => {
    const targetId = removeMatchId;
    if (!targetId) return;
    const previousMatches = [...matches];
    setRemoveMatchId(null);

    // Instant Optimistic Update
    setMatches(prev => prev.filter(m => m.id !== targetId));

    try {
      await subjectMatchApi.delete(targetId);
      toast.success('Subject match removed');
    } catch (err) {
      setMatches(previousMatches);
      toast.error(
        err.response?.data?.error
          || err.response?.data?.detail
          || err.message
          || 'Failed to remove subject match'
      );
    }
  };

  const handleApproveAllTorMatches = async () => {
    const pendingTorMatches = matches.filter(m => m.source === 'tor' && m.status === 'pending' && m.curriculum_subject);
    if (pendingTorMatches.length === 0) {
      toast.info('No pending TOR matches to approve');
      return;
    }

    const previousMatches = [...matches];
    setActioning(true);

    // Instant Optimistic Update for all pending matches
    setMatches(prev => prev.map(m => {
      if (m.source === 'tor' && m.status === 'pending' && m.curriculum_subject) {
        return { ...m, status: 'approved' };
      }
      return m;
    }));

    try {
      // Execute all approvals in parallel via Promise.all (fast!)
      await Promise.all(pendingTorMatches.map(match => subjectMatchApi.approve(match.id, '')));
      toast.success(`All ${pendingTorMatches.length} TOR matches approved!`);
      // Light background refresh of match list
      const matchesResp = await subjectMatchApi.list(id);
      setMatches(matchesResp.data || []);
    } catch (err) {
      setMatches(previousMatches);
      toast.error('Failed to approve some matches');
    } finally {
      setActioning(false);
    }
  };

  const handleManualMatchTorToCurriculum = async (torSubjectId, curriculumSubjectId) => {
    if (!torSubjectId || !curriculumSubjectId) {
      toast.info('Please select a BSIT Curriculum Subject to match.');
      return;
    }

    const curSubj = (curriculum || []).find(c => c.id === curriculumSubjectId);
    const torSubj = (torSubjects || []).find(s => s.id === torSubjectId);

    if (torSubj && curSubj && Number(torSubj.units || 0) < Number(curSubj.units || 0)) {
      toast.error(`Cannot match: Applicant course "${torSubj.code}" has ${torSubj.units} unit(s), but BSIT course "${curSubj.code}" requires ${curSubj.units} unit(s).`);
      return;
    }

    setActioning(true);
    try {
      await subjectMatchApi.create({
        application_id: application.id,
        curriculum_subject_id: curriculumSubjectId,
        tor_subject_id: torSubjectId,
        note: 'Manually matched and approved by evaluator'
      });
      toast.success(`Matched "${torSubj?.code || 'Course'}" to "${curSubj?.code || 'BSIT Course'}" successfully!`);
      await loadData();
    } catch (e) {
      toast.error(e.response?.data?.error || 'Failed to match subject');
    } finally {
      setActioning(false);
    }
  };

  const handleCreditWorkExperience = async (workExperienceId, curriculumSubjectId) => {
    if (!workExperienceId || !curriculumSubjectId) {
      toast.info('Please select both a work experience and a BSIT curriculum course.');
      return;
    }

    const curSubj = (curriculum || []).find(c => c.id === curriculumSubjectId);
    const workExp = (application?.work_experiences || []).find(w => w.id === workExperienceId);

    setActioning(true);
    try {
      await subjectMatchApi.create({
        application_id: application.id,
        curriculum_subject_id: curriculumSubjectId,
        work_experience_id: workExperienceId,
        note: `Credited from work experience (${workExp?.job_title || 'Work Experience'}) by evaluator`
      });
      toast.success(`Credited "${curSubj?.code || 'BSIT Subject'}" from "${workExp?.job_title || 'Work Experience'}" successfully!`);
      setWorkCreditTarget({ workId: '', curriculumId: '' });
      await loadData();
    } catch (e) {
      toast.error(e.response?.data?.error || 'Failed to credit from work experience');
    } finally {
      setActioning(false);
    }
  };

  const openFinalizeDialog = () => {
    const approvedMatches = matches.filter(m => ['approved', 'overridden'].includes(m.status));
    if (approvedMatches.length === 0) {
      toast.error('Cannot finalize: No subjects have been approved for accreditation.');
      return;
    }
    setFinalizeDialogOpen(true);
  };

  const confirmFinalize = async () => {
    setActioning(true);
    try {
      await applicationApi.finalize(id, { evaluator_note: evaluatorNote });
      toast.success('Application finalized successfully!');
      setFinalizationComplete(true);
      setShowFullReview(false);
      setFinalizeDialogOpen(false);
      loadData();
    } catch (err) {
      toast.error(err.response?.data?.error || 'Failed to finalize application');
    } finally {
      setActioning(false);
    }
  };

  const openRejectAppDialog = () => {
    setRejectAppDialogOpen(true);
  };

  const confirmRejectApp = async () => {
    setActioning(true);
    try {
      await applicationApi.reject(id, { evaluator_note: evaluatorNote });
      toast.success('Application rejected');
      setRejectAppDialogOpen(false);
      navigate('/evaluator');
    } catch (err) {
      toast.error('Failed to reject application');
    } finally {
      setActioning(false);
    }
  };

  const openReopenDialog = () => {
    setReopenDialogOpen(true);
  };

  const confirmReopen = async () => {
    setActioning(true);
    try {
      await applicationApi.reopen(id);
      toast.success('Application moved back to Under Review');
      setFinalizationComplete(false);
      setShowFullReview(false);
      setReopenDialogOpen(false);
      loadData();
    } catch (err) {
      toast.error(err.response?.data?.error || err.response?.data?.detail || 'Failed to reopen application');
    } finally {
      setActioning(false);
    }
  };

  const handleRunAI = async () => {
    setActioning(true);
    setScanSummary({ status: 'processing' });
    let evaluationStartedInBackground = false;
    try {
      const resp = await applicationApi.runFullEvaluation(id);
      if (resp.status === 202) {
        evaluationStartedInBackground = true;
        toast.success('AI evaluation started. You can continue reviewing while it runs.');
        const poll = setInterval(async () => {
          try {
            const appResp = await applicationApi.get(id);
            if (appResp.data?.status !== 'processing') {
              clearInterval(poll);
              const result = await loadData();
              const subjects = result?.application?.tor_subjects?.length || 0;
              const matches = result?.matches?.length || 0;
              if (appResp.data?.evaluation_error) {
                setScanSummary({ status: 'failed', error: appResp.data.evaluation_error });
                toast.error(appResp.data.evaluation_error);
              } else {
                setScanSummary({ status: 'completed', subjects, matches, scan: {} });
                toast.success(`AI evaluation complete: ${subjects} subjects scanned, ${matches} matches available.`);
              }
              setActioning(false);
            }
          } catch (pollError) {
            clearInterval(poll);
            setScanSummary({ status: 'failed', error: pollError.message || 'Failed to check evaluation status' });
            setActioning(false);
          }
        }, 2000);
        return;
      }
    } catch (err) {
      const message = err.response?.data?.error || err.message || 'Failed to run AI evaluation';
      setScanSummary({ status: 'failed', error: message });
      toast.error(message);
    } finally {
      if (!evaluationStartedInBackground) {
        setActioning(false);
      }
    }
  };

  const loadApplicantSummary = async () => {
    setSummaryLoading(true);
    try {
      const resp = await applicationApi.summary(id);
      setAppSummary(resp.data || null);
      setSummaryOpen(true);
    } catch (err) {
      toast.error('Failed to load applicant summary');
    }
    setSummaryLoading(false);
  };

  const getConfidenceColor = (confidence) => {
    if (confidence >= 85) return 'bg-emerald-100 text-emerald-800 border-emerald-300';
    if (confidence >= 60) return 'bg-amber-100 text-amber-800 border-amber-300';
    return 'bg-red-100 text-red-800 border-red-300';
  };

  // Group scanned TOR subjects by Academic Year and Semester
  const termGroups = useMemo(() => {
    const groups = {};

    (torSubjects || []).forEach(subject => {
      const year = subject.year_level || 1;
      const sem = subject.semester || 1;
      const schoolYear = (subject.school_year || '').trim();
      const termLabel = (subject.term_label || '').trim();

      let key = '';
      let title = '';
      let sortOrder = 0;

      if (termLabel) {
        key = termLabel.toLowerCase().replace(/[^a-z0-9]/g, '_');
        title = termLabel;
        const yMatch = termLabel.match(/(\d+)(?:st|nd|rd|th)?\s*year/i);
        const sMatch = termLabel.match(/(\d+)(?:st|nd|rd|th)?\s*sem/i);
        const yVal = yMatch ? parseInt(yMatch[1], 10) : year;
        const sVal = sMatch ? parseInt(sMatch[1], 10) : sem;
        sortOrder = yVal * 10 + sVal;
      } else if (year > 0 && sem > 0) {
        const yearNames = { 1: '1st Year', 2: '2nd Year', 3: '3rd Year', 4: '4th Year' };
        const semNames = { 1: '1st Semester', 2: '2nd Semester', 3: 'Summer Term' };
        const yName = yearNames[year] || `Year ${year}`;
        const sName = semNames[sem] || `Semester ${sem}`;
        key = `y${year}_s${sem}`;
        title = `${yName} · ${sName}${schoolYear ? ` (${schoolYear})` : ''}`;
        sortOrder = year * 10 + sem;
      } else if (schoolYear) {
        key = `sy_${schoolYear.replace(/[^a-z0-9]/g, '_')}`;
        title = `Academic Year ${schoolYear}`;
        sortOrder = 90;
      } else {
        key = 'general_transcript';
        title = 'General Transcript Subjects';
        sortOrder = 99;
      }

      if (!groups[key]) {
        groups[key] = {
          key,
          title,
          schoolYear,
          year,
          sem,
          sortOrder,
          subjects: []
        };
      }
      groups[key].subjects.push(subject);
    });

    return Object.values(groups).sort((a, b) => a.sortOrder - b.sortOrder);
  }, [torSubjects]);

  // Expand / collapse term accordions
  const handleToggleTerm = (termKey) => {
    setExpandedTerms(prev => ({
      ...prev,
      [termKey]: !prev[termKey]
    }));
  };

  const handleExpandAllTerms = () => {
    const allExpanded = {};
    termGroups.forEach(g => {
      allExpanded[g.key] = true;
    });
    setExpandedTerms(allExpanded);
  };

  const handleCollapseAllTerms = () => {
    setExpandedTerms({});
  };

  // Set first term open by default when data loads
  useEffect(() => {
    setExpandedTerms((current) => {
      if (termGroups.length === 0 || Object.keys(current).length > 0) return current;
      const initial = {};
      termGroups.forEach((g, idx) => {
        if (idx === 0) initial[g.key] = true;
      });
      return initial;
    });
  }, [termGroups]);

  // Approved curriculum IDs
  const approvedCurriculumIds = useMemo(() => {
    return new Set(
      matches
        .filter(m => m.curriculum_subject && ['approved', 'overridden'].includes(m.status))
        .map(m => m.curriculum_subject.id)
    );
  }, [matches]);

  // Available BSIT Curriculum subjects not yet approved
  const availableCurriculumSubjects = (curriculum || []).filter(
    c => !approvedCurriculumIds.has(c.id)
  );

  // Group available curriculum subjects by Year & Semester
  const availableCurriculumGroups = useMemo(() => {
    return groupCurriculumByYearAndSem(availableCurriculumSubjects);
  }, [availableCurriculumSubjects]);

  // Approved TOR subject IDs (strict 1-to-1 matching for transcript courses)
  const approvedTorSubjectIds = useMemo(() => {
    return new Set(
      matches
        .filter(m => m.tor_subject && ['approved', 'overridden'].includes(m.status))
        .map(m => m.tor_subject.id)
    );
  }, [matches]);

  const availableTorSubjects = (torSubjects || []).filter(
    s => !approvedTorSubjectIds.has(s.id)
  );

  // Strict 1-to-1 matching for Subject Matches:
  // - A BSIT subject already approved CANNOT match any other applicant TOR.
  // - 1 BSIT subject can ONLY match 1 applicant TOR (highest confidence match claims it).
  // - If a BSIT subject is already matched, other applicant TOR subjects targeting it are removed from Subject Matches tab.
  const validPendingTorMatches = useMemo(() => {
    const pendingWithCurriculum = matches
      .filter(m => m.source === 'tor' && m.status === 'pending' && m.curriculum_subject)
      .sort((a, b) => Number(b.confidence || 0) - Number(a.confidence || 0));

    const claimedCurriculumIds = new Set(approvedCurriculumIds);
    const valid = [];

    for (const match of pendingWithCurriculum) {
      const curId = match.curriculum_subject?.id;
      if (!curId) continue;

      if (!claimedCurriculumIds.has(curId)) {
        claimedCurriculumIds.add(curId);
        valid.push(match);
      }
    }

    return valid;
  }, [matches, approvedCurriculumIds]);

  // Map from tor_subject.id to valid pending SubjectMatch for fast lookup
  const validPendingTorMatchMap = useMemo(() => {
    const map = new Map();
    validPendingTorMatches.forEach(m => {
      if (m.tor_subject?.id) {
        map.set(m.tor_subject.id, m);
      }
    });
    return map;
  }, [validPendingTorMatches]);

  // Active Matched TOR IDs:
  // - Has an approved match, OR
  // - Has a valid 1-to-1 pending match in Subject Matches tab, OR
  // - Was explicitly rejected / disregarded
  const activeMatchedTorIds = useMemo(() => {
    const ids = new Set(approvedTorSubjectIds);
    matches
      .filter(m => m.tor_subject && m.status === 'rejected')
      .forEach(m => ids.add(m.tor_subject.id));
    validPendingTorMatches.forEach(m => {
      if (m.tor_subject?.id) ids.add(m.tor_subject.id);
    });
    return ids;
  }, [approvedTorSubjectIds, matches, validPendingTorMatches]);

  // Unmatched Applicant Scanned Subjects (TOR subjects without a curriculum match)
  const unmatchedTorSubjects = (torSubjects || []).filter(
    s => !activeMatchedTorIds.has(s.id)
  );

  // Available Work Experiences (UNLIMITED crediting: all work experiences remain selectable)
  const availableWorkExperiences = application?.work_experiences || [];

  const torMatches = matches.filter(m => m.source === 'tor' && m.curriculum_subject);
  const workMatches = matches.filter(m => (m.source === 'work_experience' || m.source === 'certification') && m.curriculum_subject);
  const allMatchedItems = matches.filter(m => m.curriculum_subject);

  const approvedMatchesList = matches.filter(
    m => ['approved', 'overridden'].includes(m.status) && m.curriculum_subject
  );
  // Include all rejected matches (with or without a curriculum subject match)
  const rejectedMatchesList = matches.filter(m => m.status === 'rejected');
  const pendingWorkMatches = matches.filter(m => (m.source === 'work_experience' || m.source === 'certification') && m.status === 'pending' && m.curriculum_subject);
  const pendingTorMatches = validPendingTorMatches;
  const pendingMatchesList = [...validPendingTorMatches, ...pendingWorkMatches];
  const totalApprovedUnits = approvedMatchesList.reduce((sum, m) => sum + Number(m.curriculum_subject?.units || 0), 0);

  const isFinalized = application?.status === 'finalized' || application?.status === 'rejected';
  const certificateDocuments = useMemo(
    () => (application?.documents || []).filter(document => document.document_type === 'certificate'),
    [application?.documents]
  );
  const activeRubricAssessment = certificateRubricAssessments[selectedRubricDocumentId] || {
    ratings: {},
    notes: '',
  };
  const rubricRatings = activeRubricAssessment.ratings;
  const rubricNotes = activeRubricAssessment.notes;
  const rubricIsDirty = Boolean(certificateRubricDirty[selectedRubricDocumentId]);
  const rubricCriteria = CERTIFICATE_RUBRIC_PREVIEW.criteria.map(criterion => ({
    ...criterion,
    weight: CERTIFICATE_RUBRIC_PREVIEW.weights[criterion.field],
  }));
  const ratedRubricCriteria = rubricCriteria.filter(
    criterion => rubricRatings[criterion.field] !== undefined
      && rubricRatings[criterion.field] !== ''
  );
  const rubricAssessedWeight = ratedRubricCriteria.reduce(
    (total, criterion) => total + criterion.weight,
    0
  );
  const rubricScore = rubricAssessedWeight
    ? Number((
      ratedRubricCriteria.reduce(
        (total, criterion) => total
          + (rubricRatings[criterion.field] / 4) * criterion.weight,
        0
      ) / rubricAssessedWeight * 100
    ).toFixed(2))
    : null;

  const handleRubricRatingChange = (field, value) => {
      const ratings = { ...activeRubricAssessment.ratings };
      if (value === '') {
        delete ratings[field];
      } else {
        ratings[field] = Number(value);
      }
      setCertificateRubricAssessments(previous => ({
        ...previous,
        [selectedRubricDocumentId]: {
          ...activeRubricAssessment,
          ratings,
        },
      }));
      setCertificateRubricDirty(previous => ({
        ...previous,
        [selectedRubricDocumentId]: true,
      }));
  };

  const handleRubricNotesChange = (notes) => {
      setCertificateRubricAssessments(previous => ({
        ...previous,
        [selectedRubricDocumentId]: {
          ...activeRubricAssessment,
          notes,
        },
      }));
      setCertificateRubricDirty(previous => ({
        ...previous,
        [selectedRubricDocumentId]: true,
      }));
  };

  const saveCertificateRubric = async () => {
      if (!selectedRubricDocumentId) return;

      setRubricSaving(true);
      try {
        const response = await documentApi.saveCertificateRubric(
          selectedRubricDocumentId,
          activeRubricAssessment
        );
        setCertificateRubricAssessments(previous => ({
          ...previous,
          [selectedRubricDocumentId]: {
            ratings: response.data.ratings || {},
            notes: response.data.notes || '',
          },
        }));
        setCertificateRubricDirty(previous => ({
          ...previous,
          [selectedRubricDocumentId]: false,
        }));
        toast.success('Certificate rubric saved');
      } catch (error) {
        toast.error(error.response?.data?.detail || 'Failed to save certificate rubric');
      } finally {
        setRubricSaving(false);
      }
  };

  if (loading) {
    return (
      <div className="min-h-screen bg-gray-50">
        <Navbar />
        <div className="flex items-center justify-center py-32">
          <Loader2 className="w-8 h-8 animate-spin text-maroon" />
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-gray-50">
      <Navbar />
      
      <div className="max-w-[1600px] w-full mx-auto px-4 sm:px-6 lg:px-8 py-8" data-testid="evaluator-review-page">
        {/* Finalization Complete Summary */}
        {finalizationComplete && !showFullReview && (
          <div className="space-y-6">
            <div className="flex items-center justify-between gap-4 flex-wrap">
              <Button
                variant="ghost"
                onClick={() => navigate('/evaluator')}
                className="text-gray-600 hover:text-gray-900 -ml-2"
                data-testid="back-to-queue-btn"
              >
                <ArrowLeft className="w-4 h-4 mr-2" />
                Back to Review Queue
              </Button>
            </div>

            <Card className="p-6 bg-white border border-gray-200 shadow-xs rounded-xl">
              <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-6">
                <div>
                  <div className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-semibold bg-emerald-50 text-emerald-700 border border-emerald-200 mb-2">
                    <CheckCircle2 className="w-4 h-4 text-emerald-600" />
                    Accreditation Finalized & Certified
                  </div>
                  <h1 className="font-serif text-2xl sm:text-3xl font-bold text-gray-900">
                    Official Accreditation Summary
                  </h1>
                  <p className="text-sm text-gray-600 mt-1">
                    Candidate: <strong className="text-gray-800">{application?.applicant?.full_name || 'Applicant'}</strong>
                    {' '}· Program: <span className="font-medium text-maroon">{application?.program?.code || 'BSIT'}</span> - {application?.program?.name || 'Bachelor of Science in Information Technology'}
                    {' '}· Application <span className="font-mono text-gray-500">#{application?.id?.slice(0, 8)}</span>
                  </p>
                </div>

                <div className="flex items-center gap-3 flex-wrap">
                  <Button
                    onClick={downloadApprovedAsPDF}
                    className="bg-maroon hover:bg-maroon/90 text-white font-semibold px-5 py-2.5 shadow-xs flex items-center gap-2"
                    data-testid="download-pdf-btn"
                  >
                    <Download className="w-4 h-4" />
                    Download Official PDF Report
                  </Button>
                  <Button
                    onClick={() => setShowFullReview(true)}
                    variant="outline"
                    className="border-gray-300 text-gray-700 hover:bg-gray-50 flex items-center gap-2"
                    data-testid="toggle-audit-view-btn"
                  >
                    <Eye className="w-4 h-4" />
                    Full Audit View
                  </Button>
                  {isEvaluator && (
                    <Button
                      onClick={openReopenDialog}
                      disabled={actioning}
                      variant="outline"
                      className="border-amber-300 text-amber-900 hover:bg-amber-50 flex items-center gap-2"
                      data-testid="reopen-for-edit-btn"
                    >
                      {actioning ? <Loader2 className="w-4 h-4 animate-spin" /> : <Clock className="w-4 h-4 text-amber-700" />}
                      Reopen for Review
                    </Button>
                  )}
                </div>
              </div>
            </Card>

            {/* Metrics */}
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
              <Card className="p-5 bg-white border border-gray-200 shadow-xs rounded-xl flex items-center gap-4">
                <div className="w-12 h-12 rounded-lg bg-emerald-50 border border-emerald-200 flex items-center justify-center text-emerald-600 flex-shrink-0">
                  <CheckCircle2 className="w-6 h-6" />
                </div>
                <div>
                  <div className="text-2xl font-bold text-gray-900">{approvedMatchesList.length}</div>
                  <div className="text-xs text-gray-500 font-medium">Subjects Credited & Approved</div>
                </div>
              </Card>

              <Card className="p-5 bg-white border border-gray-200 shadow-xs rounded-xl flex items-center gap-4">
                <div className="w-12 h-12 rounded-lg bg-rose-50 border border-rose-200 flex items-center justify-center text-maroon flex-shrink-0">
                  <BookOpen className="w-6 h-6 text-maroon" />
                </div>
                <div>
                  <div className="text-2xl font-bold text-maroon">{totalApprovedUnits} Units</div>
                  <div className="text-xs text-gray-500 font-medium">Total Academic Units Credited</div>
                </div>
              </Card>

              <Card className="p-5 bg-white border border-gray-200 shadow-xs rounded-xl flex items-center gap-4">
                <div className="w-12 h-12 rounded-lg bg-blue-50 border border-blue-200 flex items-center justify-center text-blue-600 flex-shrink-0">
                  <FileText className="w-6 h-6" />
                </div>
                <div>
                  <div className="text-2xl font-bold text-blue-900">
                    {approvedMatchesList.filter(m => m.source === 'tor').length} TOR · {approvedMatchesList.filter(m => m.source === 'work_experience').length} Work · {approvedMatchesList.filter(m => m.source === 'certification').length} Certificates
                  </div>
                  <div className="text-xs text-gray-500 font-medium">Credited Evidence Distribution</div>
                </div>
              </Card>
            </div>

            {/* Credited Subjects Table */}
            <Card className="bg-white border border-gray-200 shadow-xs rounded-xl overflow-hidden">
              <div className="px-6 py-4 bg-gray-50/80 border-b border-gray-200 flex items-center justify-between flex-wrap gap-2">
                <div className="flex items-center gap-2">
                  <CheckCircle2 className="w-5 h-5 text-emerald-600" />
                  <h2 className="font-semibold text-gray-900">
                    Credited Curriculum Subjects ({approvedMatchesList.length})
                  </h2>
                </div>
                <span className="text-xs text-gray-500">
                  Official Record of Verified & Accredited BSIT Subjects
                </span>
              </div>

              {approvedMatchesList.length === 0 ? (
                <div className="p-8 text-center text-gray-500 text-sm">
                  No approved subjects recorded for this application.
                </div>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-sm">
                    <thead>
                      <tr className="border-b border-gray-200 bg-gray-50 text-xs font-semibold uppercase tracking-wider text-gray-600">
                        <th className="py-3 px-4 w-12 text-center">#</th>
                        <th className="py-3 px-4">BSIT Curriculum Subject</th>
                        <th className="py-3 px-4">Matched Applicant Evidence</th>
                        <th className="py-3 px-4 text-center w-20">Units</th>
                        <th className="py-3 px-4 text-center w-28">Source</th>
                        <th className="py-3 px-4 text-center w-28">Match</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-gray-100">
                      {approvedMatchesList.map((match, idx) => (
                        <tr key={match.id} className="hover:bg-gray-50/60 transition-colors">
                          <td className="py-3.5 px-4 text-center text-xs font-medium text-gray-400">
                            {idx + 1}
                          </td>
                          <td className="py-3.5 px-4">
                            <div className="font-mono font-bold text-maroon text-sm">
                              {match.curriculum_subject?.code}
                            </div>
                            <div className="text-gray-900 font-medium text-xs mt-0.5">
                              {match.curriculum_subject?.title}
                            </div>
                          </td>
                          <td className="py-3.5 px-4">
                            {match.source === 'tor' && match.tor_subject ? (
                              <div className="space-y-0.5">
                                <div className="font-semibold text-gray-900 text-xs">
                                  <span className="font-mono text-blue-700 font-bold mr-1">{match.tor_subject.code}</span>
                                  {match.tor_subject.title}
                                </div>
                                <div className="text-[11px] text-gray-500 flex items-center gap-2 flex-wrap">
                                  <span>Units: <strong>{match.tor_subject.units || 0}u</strong></span>
                                  <span>·</span>
                                  <span>Grade: <strong>{match.tor_subject.grade || 'Passed'}</strong></span>
                                </div>
                              </div>
                            ) : match.source === 'work_experience' && match.work_experience ? (
                              <div className="space-y-0.5">
                                <div className="font-semibold text-purple-900 text-xs">
                                  {match.work_experience.job_title}
                                </div>
                                <div className="text-[11px] text-gray-500">
                                  {match.work_experience.company_name} ({match.work_experience.years || 0} yrs)
                                </div>
                              </div>
                            ) : match.source === 'certification' && match.certificate_valuation ? (
                              <div className="space-y-0.5">
                                <div className="font-semibold text-amber-900 text-xs">
                                  {match.certificate_valuation.certificate_title}
                                </div>
                                <div className="text-[11px] text-gray-500">
                                  {match.certificate_valuation.issuer_name} · {match.certificate_valuation.contact_hours} contact hours
                                </div>
                              </div>
                            ) : (
                              <span className="text-xs text-gray-400 italic">No direct evidence details</span>
                            )}
                          </td>
                          <td className="py-3.5 px-4 text-center">
                            <span className="font-bold text-gray-900 text-xs bg-gray-100 px-2 py-0.5 rounded">
                              {match.curriculum_subject?.units || 0}u
                            </span>
                          </td>
                          <td className="py-3.5 px-4 text-center">
                            <Badge className={
                              match.source === 'tor'
                                ? 'bg-blue-50 text-blue-700 border-blue-200 text-xs'
                                : match.source === 'certification'
                                  ? 'bg-amber-50 text-amber-800 border-amber-200 text-xs'
                                  : 'bg-purple-50 text-purple-700 border-purple-200 text-xs'
                            }>
                              {match.source === 'tor' ? 'TOR' : match.source === 'certification' ? 'Certificate' : 'Work Exp'}
                            </Badge>
                          </td>
                          <td className="py-3.5 px-4 text-center">
                            <Badge className={getConfidenceColor(match.confidence)}>
                              {match.confidence.toFixed(0)}%
                            </Badge>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </Card>

            <Card className="p-5 bg-white border border-gray-200 shadow-xs rounded-xl">
              <h3 className="font-semibold text-gray-900 text-sm mb-2 flex items-center gap-2">
                <FileText className="w-4 h-4 text-maroon" />
                Department Chair & Committee Endorsement
              </h3>
              {application?.evaluator_note ? (
                <p className="text-sm text-gray-700 bg-gray-50 p-3 rounded border border-gray-200 italic">
                  "{application.evaluator_note}"
                </p>
              ) : (
                <p className="text-xs text-gray-500 italic">
                  This accreditation decision has been officially approved and recorded under the CIT-U ETEEAP Guidelines.
                </p>
              )}
            </Card>

            <div className="flex items-center justify-between flex-wrap gap-4 pt-4 border-t border-gray-200">
              <Button
                onClick={() => navigate('/evaluator')}
                variant="outline"
                className="px-6 border-gray-300 text-gray-700 hover:bg-gray-50"
              >
                <ArrowLeft className="w-4 h-4 mr-2" />
                Return to Evaluator Queue
              </Button>

              <Button
                onClick={downloadApprovedAsPDF}
                className="bg-maroon hover:bg-maroon/90 text-white font-semibold px-6 shadow-xs flex items-center gap-2"
              >
                <Download className="w-4 h-4" />
                Download Official PDF Report
              </Button>
            </div>
          </div>
        )}

        {/* Audit Mode Notification */}
        {finalizationComplete && showFullReview && (
          <div className="mb-6 p-4 bg-amber-50 border border-amber-200 rounded-xl flex items-center justify-between flex-wrap gap-3">
            <div className="flex items-center gap-2 text-sm text-amber-900 font-medium">
              <AlertCircle className="w-4 h-4 text-amber-700" />
              <span>Viewing in Audit Mode (Application is Finalized & Certified)</span>
            </div>
            <Button
              onClick={() => setShowFullReview(false)}
              className="bg-maroon text-white text-xs px-4"
              data-testid="exit-audit-view-btn"
            >
              Back to Summary View
            </Button>
          </div>
        )}

        {/* Main Evaluator Review Workspace */}
        {(!finalizationComplete || showFullReview) && (
          <>
            {/* Header */}
            <div className="mb-6">
              <Button variant="ghost" onClick={() => navigate('/evaluator')} className="mb-4 -ml-2" data-testid="back-to-queue-btn">
                <ArrowLeft className="w-4 h-4 mr-2" />
                Back to Queue
              </Button>
              <div className="flex items-start justify-between flex-wrap gap-4">
                <div>
                  <h1 className="font-serif text-3xl font-bold mb-1">{application?.applicant?.full_name}</h1>
                  <p className="text-gray-600">
                    Application #{application?.id?.slice(0, 8)} · {application?.applicant?.email}
                  </p>
                </div>
                <div className="flex items-center gap-3">
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => setCertDrawerOpen(true)}
                    className="border-maroon/40 text-maroon hover:bg-maroon hover:text-white text-xs h-8 flex items-center gap-1.5"
                    data-testid="review-inspect-certs-btn"
                  >
                    <Award className="w-3.5 h-3.5 text-gold" />
                    Inspect Certificates ({auditLogs.length} Audit)
                  </Button>
                  <Badge className="text-base px-3 py-1 uppercase" variant="outline">
                    {application?.status?.replace('_', ' ')}
                  </Badge>
                </div>
              </div>
            </div>

            {/* Top Applicant Overview Strip */}
            <div className="grid grid-cols-1 md:grid-cols-3 gap-4 mb-6">
              {/* Card 1: Personal Info & Summary */}
              <Card className="p-4 border-gray-200 bg-white shadow-2xs">
                <div className="flex items-center justify-between mb-2">
                  <h3 className="font-serif font-semibold text-sm flex items-center gap-1.5 text-gray-900">
                    <User className="w-4 h-4 text-maroon" />
                    Personal Info
                  </h3>
                  {appSummary && (
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={loadApplicantSummary}
                      disabled={summaryLoading}
                      className="text-[11px] h-6 px-2 text-maroon hover:bg-maroon/10"
                    >
                      {summaryLoading ? <Loader2 className="w-3 h-3 animate-spin mr-1" /> : <Sparkles className="w-3 h-3 mr-1 text-maroon" />}
                      Summary
                    </Button>
                  )}
                </div>
                <div className="space-y-1 text-xs text-gray-700">
                  {application?.phone && (
                    <div className="flex items-center gap-2">
                      <Phone className="w-3.5 h-3.5 text-gray-400 flex-shrink-0" />
                      <span>{application.phone}</span>
                    </div>
                  )}
                  {application?.address && (
                    <div className="flex items-start gap-2">
                      <MapPin className="w-3.5 h-3.5 text-gray-400 mt-0.5 flex-shrink-0" />
                      <span className="line-clamp-1">{application.address}</span>
                    </div>
                  )}
                  {application?.birth_date && (
                    <div className="flex items-center gap-2">
                      <Calendar className="w-3.5 h-3.5 text-gray-400 flex-shrink-0" />
                      <span>{new Date(application.birth_date).toLocaleDateString()}</span>
                    </div>
                  )}
                  {appSummary?.summary && (
                    <div className="text-[11px] text-gray-600 bg-gray-50 p-2 rounded border border-gray-200 mt-1 line-clamp-2">
                      {appSummary.summary}
                    </div>
                  )}
                </div>
              </Card>

              {/* Card 2: Uploaded Documents */}
              <Card className="p-4 border-gray-200 bg-white shadow-2xs">
                <h3 className="font-serif font-semibold text-sm mb-2 flex items-center gap-1.5 text-gray-900">
                  <FileText className="w-4 h-4 text-maroon" />
                  Uploaded Documents ({application?.documents?.length || 0})
                </h3>
                <div className="space-y-1.5 max-h-28 overflow-y-auto pr-1">
                  {application?.documents?.length > 0 ? (
                    application.documents.map((doc) => (
                      <button 
                        key={doc.id} 
                        onClick={() => openDocumentPreview(doc)}
                        className="w-full text-left text-xs bg-gray-50 hover:bg-maroon/5 hover:border-maroon/30 border border-transparent rounded p-1.5 transition-colors group flex items-center justify-between gap-2" 
                        data-testid={`doc-preview-${doc.id}`}
                      >
                        <div className="min-w-0 flex-1 truncate">
                          <span className="font-medium text-gray-800 text-[11px] truncate block">{doc.file_name}</span>
                          <span className="text-[10px] text-gray-500 capitalize">
                            {doc.document_type?.replace('_', ' ')} · {Math.round((doc.file_size || 0) / 1024)} KB
                            {doc.file_available === false ? ' · file unavailable' : ''}
                          </span>
                        </div>
                        <div className="flex items-center gap-1 flex-shrink-0">
                          {doc.ocr_status === 'completed' && <CheckCircle2 className="w-3 h-3 text-green-600" />}
                          {doc.ocr_status === 'processing' && <Loader2 className="w-3 h-3 animate-spin text-yellow-600" />}
                          {doc.ocr_status === 'failed' && <XCircle className="w-3 h-3 text-red-600" />}
                          <Eye className="w-3.5 h-3.5 text-gray-400 group-hover:text-maroon" />
                        </div>
                      </button>
                    ))
                  ) : (
                    <p className="text-xs text-gray-500 italic">No documents uploaded</p>
                  )}
                </div>
                {application?.documents
                  ?.filter((doc) => doc.document_type === 'certificate')
                  .map((doc) => (
                    <CertificateValuationPanel
                      key={doc.id}
                      document={doc}
                      applicationId={id}
                      curriculum={curriculum}
                      matches={matches}
                      onUpdated={(updatedDocument) => setApplication((current) => ({
                        ...current,
                        documents: current.documents.map((item) => (
                          item.id === updatedDocument.id ? updatedDocument : item
                        )),
                      }))}
                      onCredited={loadData}
                    />
                  ))}
              </Card>

              {/* Card 3: Work Experience */}
              <Card className="p-4 border-gray-200 bg-white shadow-2xs">
                <h3 className="font-serif font-semibold text-sm mb-2 flex items-center gap-1.5 text-gray-900">
                  <Briefcase className="w-4 h-4 text-purple-700" />
                  Work Experience ({application?.work_experiences?.length || 0})
                </h3>
                <div className="space-y-1.5 max-h-28 overflow-y-auto pr-1">
                  {application?.work_experiences?.length > 0 ? (
                    application.work_experiences.map((exp) => (
                      <div key={exp.id} className="text-xs p-1.5 rounded bg-purple-50/60 border border-purple-100" data-testid={`work-exp-${exp.id}`}>
                        <div className="font-semibold text-purple-950 text-[11px] truncate">{exp.job_title}</div>
                        <div className="text-[10px] text-purple-700">{exp.company_name} · {exp.years} years</div>
                      </div>
                    ))
                  ) : (
                    <p className="text-xs text-gray-500 italic">No work experience listed</p>
                  )}
                </div>
              </Card>
            </div>

            <Card className="p-5 mb-6 border-amber-200 bg-white shadow-2xs" data-testid="certificate-rubric-card">
              <div className="flex items-start justify-between gap-4 flex-wrap mb-4">
                <div>
                  <h2 className="font-serif font-semibold text-lg text-gray-900">Certificate Valuation Rubric</h2>
                  <p className="text-sm text-amber-800 mt-1">
                    Chair ratings and notes are saved per certificate. The preview score does not affect credit decisions.
                  </p>
                </div>
                <div className="flex flex-wrap items-end gap-3">
                  <label className="text-xs font-medium text-gray-700">
                    Certificate
                    <select
                      aria-label="Certificate for rubric assessment"
                      className="mt-1 h-9 min-w-48 rounded-md border border-gray-300 bg-white px-3 text-sm"
                      value={selectedRubricDocumentId}
                      disabled={!isEvaluator || isFinalized || certificateDocuments.length === 0}
                      onChange={event => setSelectedRubricDocumentId(event.target.value)}
                    >
                      {certificateDocuments.length === 0 && <option value="">No certificates uploaded</option>}
                      {certificateDocuments.map(document => (
                        <option key={document.id} value={String(document.id)}>
                          {document.file_name}
                        </option>
                      ))}
                    </select>
                  </label>
                  <Badge variant="outline" className="border-amber-300 text-amber-800">
                    {application?.program?.code || 'BSIT'} · Preview score
                  </Badge>
                </div>
              </div>
              {certificateDocuments.length === 0 && (
                <p className="mb-4 text-sm text-gray-500">Upload a certificate before recording a rubric assessment.</p>
              )}
              <div className="mb-4 rounded-lg border border-blue-100 bg-blue-50/60 p-3 text-sm text-blue-900">
                Contact-hour benchmark: {CERTIFICATE_RUBRIC_PREVIEW.contactHoursBenchmark} hours.
                Draft weights total 100%; scoring here is only for preview.
              </div>

              <div className="space-y-3">
                {rubricCriteria.map(criterion => (
                  <div
                    key={criterion.field}
                    className="grid grid-cols-1 items-center gap-3 border-b border-gray-100 pb-3 md:grid-cols-[1fr_180px]"
                  >
                    <div>
                      <div className="text-sm font-medium text-gray-900">
                        {criterion.label}
                        <span className="ml-2 text-xs text-gray-500">Weight: {criterion.weight}%</span>
                      </div>
                      <p className="mt-0.5 text-xs text-gray-600">{criterion.description}</p>
                    </div>
                    <select
                      aria-label={`${criterion.label} rating`}
                      className="h-9 w-full rounded-md border border-gray-300 bg-white px-3 text-sm disabled:bg-gray-50 disabled:text-gray-500"
                      value={rubricRatings[criterion.field] ?? ''}
                      disabled={!isEvaluator || isFinalized || !selectedRubricDocumentId
                        || rubricLoadingDocumentId === selectedRubricDocumentId}
                      onChange={event => handleRubricRatingChange(criterion.field, event.target.value)}
                    >
                      <option value="">Not assessed</option>
                      <option value="0">0 - No evidence</option>
                      <option value="1">1 - Limited</option>
                      <option value="2">2 - Partial</option>
                      <option value="3">3 - Meets</option>
                      <option value="4">4 - Strong</option>
                    </select>
                  </div>
                ))}
              </div>

              <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
                <div>
                  <div className="text-lg font-semibold text-gray-900">
                    Preview score: {rubricScore === null ? '—' : `${rubricScore}%`}
                  </div>
                  <p className="text-xs text-gray-500">
                    Based on {ratedRubricCriteria.length} of {rubricCriteria.length} rated criteria; unrated weights are normalized.
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-3">
                  <p className="text-xs text-gray-500" role="status">
                    {isFinalized
                      ? 'Read-only while finalized.'
                      : rubricLoadingDocumentId === selectedRubricDocumentId
                        ? 'Loading saved ratings...'
                        : rubricSaving
                          ? 'Saving...'
                          : rubricIsDirty ? 'Unsaved changes' : 'Saved'}
                  </p>
                  <Button
                    type="button"
                    size="sm"
                    onClick={saveCertificateRubric}
                    disabled={!isEvaluator || isFinalized || !selectedRubricDocumentId
                      || !rubricIsDirty || rubricSaving}
                  >
                    {rubricSaving ? 'Saving...' : 'Save rubric'}
                  </Button>
                </div>
              </div>

              <label htmlFor="certificate-rubric-notes" className="mb-1 mt-4 block text-sm font-medium text-gray-700">
                Chair notes for this certificate
              </label>
              <Textarea
                id="certificate-rubric-notes"
                rows={3}
                value={rubricNotes}
                disabled={!isEvaluator || isFinalized || !selectedRubricDocumentId
                  || rubricLoadingDocumentId === selectedRubricDocumentId}
                onChange={event => handleRubricNotesChange(event.target.value)}
                placeholder="Optional notes for this certificate"
              />
            </Card>

            {/* Side-by-Side Main Evaluation Workspace */}
            <div className="grid grid-cols-1 xl:grid-cols-2 gap-6 items-start">
              {/* LEFT COLUMN: Subject Matches & Unmatched Scanned Subjects */}
              <div
                className="space-y-6 xl:sticky xl:top-6 panel-scroll"
                style={{ maxHeight: 'calc(100vh - 140px)', overflowY: 'auto', overflowX: 'hidden', paddingRight: '4px' }}
              >
                {scanSummary && (
                  <Card className={`p-3 border ${scanSummary.status === 'failed' ? 'border-red-200 bg-red-50' : 'border-blue-200 bg-blue-50'}`} data-testid="ai-scan-status">
                    <div className="flex items-center gap-2 text-sm font-semibold text-gray-800">
                      {scanSummary.status === 'processing' && <Loader2 className="w-4 h-4 animate-spin text-blue-700" />}
                      {scanSummary.status === 'completed' && <CheckCircle2 className="w-4 h-4 text-green-600" />}
                      {scanSummary.status === 'failed' && <XCircle className="w-4 h-4 text-red-600" />}
                      {scanSummary.status === 'processing' ? 'AI scan in progress...' : scanSummary.status === 'failed' ? 'AI scan failed' : 'AI scan completed'}
                    </div>
                    {scanSummary.status === 'completed' && (
                      <div className="mt-1 text-xs text-gray-700">
                        {scanSummary.subjects} subjects scanned · {scanSummary.matches} matches available
                        {scanSummary.scan?.missing_documents?.length > 0 && (
                          <div className="mt-1 text-amber-700">Unavailable files: {scanSummary.scan.missing_documents.join(', ')}</div>
                        )}
                      </div>
                    )}
                    {scanSummary.error && <div className="mt-1 text-xs text-red-700">{scanSummary.error}</div>}
                  </Card>
                )}
                <Card className="p-5 border-gray-200 bg-white shadow-2xs">
                  <div className="flex items-center justify-between mb-4 flex-wrap gap-3">
                    <h3 className="font-serif font-semibold text-lg flex items-center gap-2 text-gray-900">
                      <BookOpen className="w-5 h-5 text-maroon" />
                      Subject Matches ({pendingMatchesList.length})
                    </h3>
                    <div className="flex gap-2 flex-wrap">
                      {!isFinalized && isEvaluator && pendingTorMatches.length > 0 && (
                        <Button 
                          onClick={handleApproveAllTorMatches}
                          disabled={actioning}
                          size="sm"
                          variant="outline"
                          className="border-green-300 text-green-600 hover:bg-green-50 text-xs h-8"
                          data-testid="approve-all-tor-btn"
                        >
                          {actioning ? <Loader2 className="w-4 h-4 mr-1.5 animate-spin" /> : <CheckCircle2 className="w-4 h-4 mr-1.5" />}
                          Approve All TOR ({pendingTorMatches.length})
                        </Button>
                      )}
                      {!isFinalized && isEvaluator && (
                        <Button 
                          onClick={handleRunAI}
                          disabled={actioning}
                          size="sm"
                          variant="outline"
                          className="border-maroon text-maroon hover:bg-maroon hover:text-white text-xs h-8"
                          data-testid="run-ai-eval-btn-top"
                        >
                          {actioning ? <Loader2 className="w-4 h-4 mr-1.5 animate-spin" /> : <Sparkles className="w-4 h-4 mr-1.5" />}
                          {matches.length === 0 ? 'Run AI Evaluation' : 'Re-run AI'}
                        </Button>
                      )}
                    </div>
                  </div>

                  {/* ── TOR Extraction Smart Summary ── */}
                  {torSubjects && torSubjects.length > 0 && (() => {
                    const totalExtracted   = torSubjects.length;
                    const totalUnits       = torSubjects.reduce((s, t) => s + Number(t.units || 0), 0);
                    const approvedCount    = approvedMatchesList.length;
                    const approvedUnits    = approvedMatchesList.reduce((s, m) => s + Number(m.curriculum_subject?.units || 0), 0);
                    const rejectedCount    = rejectedMatchesList.length;
                    const pendingCount     = pendingMatchesList.length;
                    const unmatchedCount   = unmatchedTorSubjects.length;
                    const reviewedCount    = approvedCount + rejectedCount;
                    const progressPct      = totalExtracted > 0 ? Math.round((reviewedCount / totalExtracted) * 100) : 0;

                    return (
                      <div className="mb-4 rounded-xl border border-blue-100 bg-gradient-to-br from-slate-50 to-blue-50/60 p-3.5 space-y-3">
                        {/* Title row */}
                        <div className="flex items-center justify-between flex-wrap gap-2">
                          <div className="flex items-center gap-2">
                            <Sparkles className="w-4 h-4 text-maroon" />
                            <span className="text-xs font-semibold text-gray-800">TOR Extraction Summary</span>
                          </div>
                          <span className="text-[11px] text-gray-500 italic">
                            {totalExtracted} subject{totalExtracted !== 1 ? 's' : ''} extracted · {totalUnits} total units scanned
                          </span>
                        </div>

                        {/* Stat chips */}
                        <div className="flex flex-wrap gap-2">
                          <div className="flex items-center gap-1.5 bg-white border border-gray-200 rounded-lg px-2.5 py-1.5 shadow-2xs">
                            <div className="w-2 h-2 rounded-full bg-emerald-500" />
                            <span className="text-[11px] font-semibold text-gray-700">{approvedCount}</span>
                            <span className="text-[11px] text-gray-500">Approved</span>
                            {approvedCount > 0 && (
                              <span className="text-[10px] text-emerald-700 font-medium ml-0.5">({approvedUnits}u credited)</span>
                            )}
                          </div>
                          <div className="flex items-center gap-1.5 bg-white border border-gray-200 rounded-lg px-2.5 py-1.5 shadow-2xs">
                            <div className="w-2 h-2 rounded-full bg-amber-400" />
                            <span className="text-[11px] font-semibold text-gray-700">{pendingCount}</span>
                            <span className="text-[11px] text-gray-500">Pending Review</span>
                          </div>
                          <div className="flex items-center gap-1.5 bg-white border border-gray-200 rounded-lg px-2.5 py-1.5 shadow-2xs">
                            <div className="w-2 h-2 rounded-full bg-orange-400" />
                            <span className="text-[11px] font-semibold text-gray-700">{unmatchedCount}</span>
                            <span className="text-[11px] text-gray-500">Unmatched</span>
                          </div>
                          <div className="flex items-center gap-1.5 bg-white border border-gray-200 rounded-lg px-2.5 py-1.5 shadow-2xs">
                            <div className="w-2 h-2 rounded-full bg-red-400" />
                            <span className="text-[11px] font-semibold text-gray-700">{rejectedCount}</span>
                            <span className="text-[11px] text-gray-500">Rejected</span>
                          </div>
                        </div>

                        {/* Progress bar */}
                        <div className="space-y-1">
                          <div className="flex items-center justify-between">
                            <span className="text-[10px] text-gray-500 font-medium">Evaluation Progress</span>
                            <span className="text-[10px] font-bold text-gray-700">{progressPct}% reviewed</span>
                          </div>
                          <div className="h-1.5 w-full bg-gray-200 rounded-full overflow-hidden">
                            <div
                              className="h-full rounded-full transition-all duration-500"
                              style={{
                                width: `${progressPct}%`,
                                background: progressPct === 100
                                  ? 'linear-gradient(90deg, #10b981, #059669)'
                                  : 'linear-gradient(90deg, #7a1e2b, #d4a747)'
                              }}
                            />
                          </div>
                          <div className="text-[10px] text-gray-400 text-right">
                            {reviewedCount} of {totalExtracted} subjects reviewed
                          </div>
                        </div>
                      </div>
                    );
                  })()}

                  <Tabs defaultValue="all">
                    <div className="flex items-center justify-between mb-4 flex-wrap gap-2">
                      <TabsList>
                        <TabsTrigger value="all">All ({pendingMatchesList.length})</TabsTrigger>
                        <TabsTrigger value="tor">From TOR ({pendingTorMatches.length})</TabsTrigger>
                        <TabsTrigger value="work">From Work ({pendingWorkMatches.length})</TabsTrigger>
                      </TabsList>

                      <div className="flex items-center gap-1.5">
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={handleExpandAllTerms}
                          className="text-xs h-7 text-gray-600 hover:text-gray-900"
                        >
                          Expand All
                        </Button>
                        <span className="text-gray-300">·</span>
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={handleCollapseAllTerms}
                          className="text-xs h-7 text-gray-600 hover:text-gray-900"
                        >
                          Collapse All
                        </Button>
                      </div>
                    </div>
                    
                    <div>
                      {/* TAB: ALL PENDING MATCHES GROUPED BY YEAR & SEMESTER */}
                      <TabsContent value="all" className="space-y-4">
                        {pendingMatchesList.length === 0 ? (
                          <div className="p-8 text-center text-gray-500 text-sm border rounded-lg bg-white shadow-2xs">
                            {approvedMatchesList.length > 0 ? (
                              <div>
                                <CheckCircle2 className="w-8 h-8 text-emerald-600 mx-auto mb-2 opacity-80" />
                                <div className="font-semibold text-gray-800 mb-1">All matched subjects have been approved!</div>
                                <div className="text-xs text-gray-500">
                                  Check the <strong>Approved Subjects</strong> table on the right for credited courses and PDF export.
                                </div>
                              </div>
                            ) : (
                              'No subjects matched yet. Match subjects from the Unmatched Applicant Scanned Subjects table below.'
                            )}
                          </div>
                        ) : (
                          <>
                            {termGroups.map((group) => {
                              const isExpanded = !!expandedTerms[group.key];
                              const groupMatches = group.subjects
                                .map(s => validPendingTorMatchMap.get(s.id))
                                .filter(Boolean);
                              
                              if (groupMatches.length === 0) return null;

                              const groupTotalUnits = groupMatches.reduce(
                                (sum, m) => sum + Number(m.curriculum_subject?.units || m.tor_subject?.units || 0),
                                0
                              );

                              return (
                                <div key={group.key} className="border border-gray-200 rounded-lg overflow-hidden bg-white shadow-2xs">
                                  {/* Semester Accordion Dropdown Header */}
                                  <button
                                    type="button"
                                    onClick={() => handleToggleTerm(group.key)}
                                    className="w-full flex items-center justify-between p-3.5 bg-gray-50/80 hover:bg-gray-100/90 transition-colors text-left border-b border-gray-200"
                                  >
                                    <div className="flex items-center gap-2.5">
                                      <div className="p-1 rounded bg-white border border-gray-200 text-gray-600">
                                        {isExpanded ? (
                                          <ChevronDown className="w-4 h-4 text-maroon" />
                                        ) : (
                                          <ChevronRight className="w-4 h-4 text-gray-500" />
                                        )}
                                      </div>
                                      <span className="font-semibold text-sm text-gray-900">
                                        {group.title}
                                      </span>
                                      <Badge variant="outline" className="text-xs bg-white font-medium">
                                        {groupMatches.length} {groupMatches.length === 1 ? 'Pending Subject' : 'Pending Subjects'} · {groupTotalUnits} Units
                                      </Badge>
                                    </div>

                                    <div className="flex items-center gap-2">
                                      <Badge className="bg-amber-50 text-amber-700 border-amber-200 text-xs">
                                        {groupMatches.length} Pending
                                      </Badge>
                                    </div>
                                  </button>

                                  {/* Dropped Down Subjects of That Semester */}
                                  {isExpanded && (
                                    <div className="p-4 space-y-3 bg-gray-50/30">
                                      {group.subjects.map((subj) => {
                                        const match = validPendingTorMatchMap.get(subj.id);
                                        if (!match) return null;
                                        return (
                                          <SubjectMatchCard
                                            key={subj.id}
                                            subject={subj}
                                            match={match}
                                            onApprove={handleApproveMatch}
                                            onReject={handleRejectMatch}
                                            getConfidenceColor={getConfidenceColor}
                                            disabled={isFinalized || !isEvaluator}
                                            isApproving={approvingMatchId === match.id}
                                            documents={application?.documents || []}
                                            onOpenTorEvidence={(m) => {
                                              const evidence = buildTorEvidence(m, application?.documents || []);
                                              setTorEvidenceMatch({ match: m, evidence });
                                            }}
                                            torSubjects={availableTorSubjects}
                                            workExperiences={availableWorkExperiences}
                                            availableCurriculum={availableCurriculumSubjects}
                                            onManualMatch={handleManualMatchTorToCurriculum}
                                            onReassign={loadData}
                                            onBrowseModal={setBrowseModalTarget}
                                            onRemoveMatch={setRemoveMatchId}
                                          />
                                        );
                                      })}
                                    </div>
                                  )}
                                </div>
                              );
                            })}

                            {/* Pending Work matches in All tab */}
                            {pendingWorkMatches.length > 0 && (
                              <div className="space-y-3 pt-2">
                                <div className="flex items-center gap-2 pb-1 border-b border-gray-200">
                                  <Briefcase className="w-4 h-4 text-purple-700" />
                                  <h4 className="font-semibold text-sm text-gray-900">Pending Work Experience Review ({pendingWorkMatches.length})</h4>
                                </div>
                                {pendingWorkMatches.map((match) => (
                                  <WorkMatchCard
                                    key={match.id}
                                    match={match}
                                    onApprove={handleApproveMatch}
                                    onReject={handleRejectMatch}
                                    getConfidenceColor={getConfidenceColor}
                                    disabled={isFinalized || !isEvaluator}
                                    isApproving={approvingMatchId === match.id}
                                    onBrowseModal={setBrowseModalTarget}
                                    onRemoveMatch={setRemoveMatchId}
                                  />
                                ))}
                              </div>
                            )}
                          </>
                        )}
                      </TabsContent>

                      {/* TAB: FROM TOR */}
                      <TabsContent value="tor" className="space-y-4">
                        {pendingTorMatches.length === 0 ? (
                          <div className="p-8 text-center text-gray-500 text-sm border rounded-lg bg-white shadow-2xs">
                            {approvedMatchesList.filter(m => m.source === 'tor').length > 0 ? (
                              <div>
                                <CheckCircle2 className="w-8 h-8 text-emerald-600 mx-auto mb-2 opacity-80" />
                                <div className="font-semibold text-gray-800 mb-1">All transcript subject matches have been approved!</div>
                                <div className="text-xs text-gray-500">
                                  Check the <strong>Approved Subjects</strong> table on the right for credited courses and PDF export.
                                </div>
                              </div>
                            ) : (
                              'No transcript subjects matched yet. Match subjects from the Unmatched Applicant Scanned Subjects table below.'
                            )}
                          </div>
                        ) : (
                          termGroups.map((group) => {
                            const isExpanded = !!expandedTerms[group.key];
                            const groupMatches = group.subjects
                              .map(s => validPendingTorMatchMap.get(s.id))
                              .filter(Boolean);
                            
                            if (groupMatches.length === 0) return null;

                            const groupTotalUnits = groupMatches.reduce(
                              (sum, m) => sum + Number(m.curriculum_subject?.units || m.tor_subject?.units || 0),
                              0
                            );

                            return (
                              <div key={group.key} className="border border-gray-200 rounded-lg overflow-hidden bg-white shadow-2xs">
                                <button
                                  type="button"
                                  onClick={() => handleToggleTerm(group.key)}
                                  className="w-full flex items-center justify-between p-3.5 bg-gray-50/80 hover:bg-gray-100/90 transition-colors text-left border-b border-gray-200"
                                >
                                  <div className="flex items-center gap-2.5">
                                    <div className="p-1 rounded bg-white border border-gray-200 text-gray-600">
                                      {isExpanded ? <ChevronDown className="w-4 h-4 text-maroon" /> : <ChevronRight className="w-4 h-4 text-gray-500" />}
                                    </div>
                                    <span className="font-semibold text-sm text-gray-900">{group.title}</span>
                                    <Badge variant="outline" className="text-xs bg-white font-medium">
                                      {groupMatches.length} {groupMatches.length === 1 ? 'Pending Subject' : 'Pending Subjects'} · {groupTotalUnits} Units
                                    </Badge>
                                  </div>

                                  <div className="flex items-center gap-2">
                                    <Badge className="bg-amber-50 text-amber-700 border-amber-200 text-xs">
                                      {groupMatches.length} Pending
                                    </Badge>
                                  </div>
                                </button>

                                {isExpanded && (
                                  <div className="p-4 space-y-3 bg-gray-50/30">
                                    {group.subjects.map((subj) => {
                                      const match = validPendingTorMatchMap.get(subj.id);
                                      if (!match) return null;
                                      return (
                                        <SubjectMatchCard
                                          key={subj.id}
                                          subject={subj}
                                          match={match}
                                          onApprove={handleApproveMatch}
                                          onReject={handleRejectMatch}
                                          getConfidenceColor={getConfidenceColor}
                                          disabled={isFinalized || !isEvaluator}
                                          isApproving={approvingMatchId === match.id}
                                          documents={application?.documents || []}
                                          onOpenTorEvidence={(m) => {
                                            const evidence = buildTorEvidence(m, application?.documents || []);
                                            setTorEvidenceMatch({ match: m, evidence });
                                          }}
                                          torSubjects={availableTorSubjects}
                                          workExperiences={availableWorkExperiences}
                                          availableCurriculum={availableCurriculumSubjects}
                                          onManualMatch={handleManualMatchTorToCurriculum}
                                          onReassign={loadData}
                                          onBrowseModal={setBrowseModalTarget}
                                          onRemoveMatch={setRemoveMatchId}
                                        />
                                      );
                                    })}
                                  </div>
                                )}
                              </div>
                            );
                          })
                        )}
                      </TabsContent>

                      {/* TAB: FROM WORK */}
                      <TabsContent value="work" className="space-y-4">
                        {/* Multi-Crediting Evaluator Tool for Work Experience */}
                        {!isFinalized && isEvaluator && availableWorkExperiences.length > 0 && availableCurriculumSubjects.length > 0 && (
                          <Card className="p-4 bg-purple-50/70 border border-purple-200 rounded-lg shadow-2xs mb-3 space-y-2">
                            <div className="flex items-center justify-between mb-2 flex-wrap gap-2">
                              <h4 className="font-semibold text-purple-950 text-xs flex items-center gap-1.5">
                                <Briefcase className="w-3.5 h-3.5 text-purple-700" />
                                Credit Work Experience to BSIT Course (Multi-Subject Crediting)
                              </h4>
                              <span className="text-[11px] text-purple-700 font-medium">
                                A single work experience role can credit multiple BSIT subjects
                              </span>
                            </div>

                            <div className="flex items-center gap-2 flex-wrap sm:flex-nowrap">
                              {availableWorkExperiences.length > 1 ? (
                                <select
                                  className="border border-purple-300 text-xs rounded px-2.5 py-1.5 bg-white text-gray-800 flex-1 min-w-[200px] focus:outline-none focus:ring-1 focus:ring-purple-500"
                                  value={workCreditTarget.workId || availableWorkExperiences[0]?.id || ''}
                                  onChange={(e) => setWorkCreditTarget(prev => ({ ...prev, workId: e.target.value }))}
                                >
                                  {availableWorkExperiences.map(w => (
                                    <option key={w.id} value={w.id}>
                                      {w.job_title} at {w.company_name} ({w.years} yrs)
                                    </option>
                                  ))}
                                </select>
                              ) : (
                                <div className="text-xs font-medium text-purple-950 bg-white border border-purple-200 px-3 py-1.5 rounded flex-1">
                                  {availableWorkExperiences[0]?.job_title} at {availableWorkExperiences[0]?.company_name} ({availableWorkExperiences[0]?.years} yrs)
                                </div>
                              )}

                              <Button
                                size="sm"
                                onClick={() => {
                                  const targetWork = availableWorkExperiences.find(w => String(w.id) === String(workCreditTarget.workId || availableWorkExperiences[0]?.id));
                                  if (targetWork) {
                                    setBrowseModalTarget({ workExperience: targetWork });
                                  }
                                }}
                                className="bg-purple-700 hover:bg-purple-800 text-white text-xs h-8 px-4 flex-shrink-0 flex items-center gap-1.5 font-medium shadow-2xs"
                              >
                                <BookOpen className="w-3.5 h-3.5" />
                                Browse Curriculum to Credit
                              </Button>
                            </div>
                          </Card>
                        )}

                        {pendingWorkMatches.length === 0 ? (
                          <div className="p-8 text-center text-gray-500 text-sm border rounded-lg bg-white shadow-2xs">
                            {approvedMatchesList.filter(m => m.source === 'work_experience').length > 0 ? (
                              <div>
                                <CheckCircle2 className="w-8 h-8 text-emerald-600 mx-auto mb-2 opacity-80" />
                                <div className="font-semibold text-gray-800 mb-1">All work experience matches have been approved!</div>
                                <div className="text-xs text-gray-500">
                                  Check the <strong>Approved Subjects</strong> table on the right for credited courses and PDF export.
                                </div>
                              </div>
                            ) : (
                              'No BSIT courses currently pending review from work experience. Click "Browse Curriculum to Credit" above to credit from applicant\'s work experience.'
                            )}
                          </div>
                        ) : (
                          pendingWorkMatches.map((match) => (
                            <WorkMatchCard
                              key={match.id}
                              match={match}
                              onApprove={handleApproveMatch}
                              onReject={handleRejectMatch}
                              getConfidenceColor={getConfidenceColor}
                              disabled={isFinalized || !isEvaluator}
                              isApproving={approvingMatchId === match.id}
                              availableCurriculum={availableCurriculumSubjects}
                              onReassign={loadData}
                              onBrowseModal={setBrowseModalTarget}
                              onRemoveMatch={setRemoveMatchId}
                            />
                          ))
                        )}
                      </TabsContent>
                    </div>
                  </Tabs>
                </Card>

                {/* Unmatched Applicant Scanned Subjects Table */}
                {unmatchedTorSubjects.length > 0 && (
                  <UnmatchedApplicantSubjectsTable
                    unmatchedSubjects={unmatchedTorSubjects}
                    onBrowseSubject={(subj) => setBrowseModalTarget({ subject: subj })}
                    onDisregard={!isFinalized && isEvaluator ? handleDisregardUnmatched : null}
                    canReview={isEvaluator}
                    isFinalized={isFinalized}
                    onPreviewTor={openDocumentPreview}
                    documents={application?.documents || []}
                  />
                )}
              </div>

              {/* RIGHT COLUMN: Department Chair Decision (Summary of Approved & Rejected Subjects) */}
              <div
                className="space-y-6 xl:sticky xl:top-6 panel-scroll"
                style={{ maxHeight: 'calc(100vh - 140px)', overflowY: 'auto', overflowX: 'hidden', paddingRight: '4px' }}
              >
                {!isFinalized && isEvaluator && (
                  <Card className="p-5 border-gray-200 shadow-sm bg-white space-y-4">
                    <div className="flex items-center justify-between flex-wrap gap-2 pb-3 border-b border-gray-200">
                      <div>
                        <h3 className="font-serif font-semibold text-lg text-gray-900 flex items-center gap-2">
                          <CheckCircle2 className="w-5 h-5 text-maroon" />
                          Department Chair Decision
                        </h3>
                        <p className="text-xs text-gray-500">Live accreditation summary & official certification records</p>
                      </div>
                      <div className="flex items-center gap-2">
                        <Badge className="bg-emerald-50 text-emerald-800 border-emerald-200 text-xs px-2.5 py-1">
                          {totalApprovedUnits} Units Credited ({approvedMatchesList.length} Subjects)
                        </Badge>
                        {approvedMatchesList.length > 0 && (
                          <Button
                            size="sm"
                            variant="outline"
                            onClick={downloadApprovedAsPDF}
                            className="text-xs h-7 flex items-center gap-1.5 border-gray-300 text-gray-700 hover:bg-gray-50"
                          >
                            <Download className="w-3.5 h-3.5" />
                            PDF
                          </Button>
                        )}
                      </div>
                    </div>
                    
                    {/* Summary Tables: Approved & Rejected */}
                    <div className="space-y-4">
                      {/* Approved Subjects Table */}
                      <div className="rounded-xl border border-blue-200 bg-blue-50/60 p-4">
                        <div className="mb-2.5 flex items-center justify-between flex-wrap gap-2">
                          <h4 className="font-semibold text-blue-950 flex items-center gap-1.5 text-sm">
                            <CheckCircle2 className="w-4 h-4 text-emerald-600" />
                            Approved Subjects ({approvedMatchesList.length})
                          </h4>
                          <span className="text-xs text-blue-800 bg-blue-100/90 px-2 py-0.5 rounded-full font-semibold">
                            {totalApprovedUnits} Units
                          </span>
                        </div>

                        {approvedMatchesList.length === 0 ? (
                          <div className="p-6 text-center text-xs text-gray-500 bg-white rounded-lg border border-blue-100 italic">
                            No subjects approved yet. Review matched subjects on the left and click "Approve" to record accreditation.
                          </div>
                        ) : (
                          <div
                            className="overflow-x-auto border border-blue-200 rounded-lg bg-white shadow-2xs table-scroll"
                            style={{ maxHeight: '260px', overflowY: 'auto' }}
                          >
                            <table className="w-full text-xs">
                              <thead className="bg-blue-100/80 border-b border-blue-200 text-blue-950 font-semibold uppercase tracking-wider text-[11px] sticky top-0 z-10">
                                <tr>
                                  <th className="text-left py-2.5 px-3 w-[26%]">BSIT Subject</th>
                                  <th className="text-left py-2.5 px-3 w-[40%]">Applicant Evidence</th>
                                  <th className="text-center py-2.5 px-2 w-[8%]">Units</th>
                                  <th className="text-center py-2.5 px-2 w-[10%]">Source</th>
                                  <th className="text-center py-2.5 px-2 w-[16%]">Actions</th>
                                </tr>
                              </thead>
                              <tbody className="divide-y divide-blue-100/70">
                                {approvedMatchesList.map((match) => {
                                  const certificateDocument = match.certificate_valuation
                                    ? getCertificateEvidenceDocument(match.certificate_valuation)
                                    : null;
                                  return (
                                  <tr key={match.id} className="hover:bg-blue-50/40 transition-colors">
                                    <td className="py-2.5 px-3 align-top">
                                      <div className="font-mono font-bold text-blue-700 text-xs">{match.curriculum_subject?.code || 'N/A'}</div>
                                      <div className="text-[11px] text-gray-800 font-medium leading-tight mt-0.5">{match.curriculum_subject?.title || 'N/A'}</div>
                                    </td>
                                    <td className="py-2.5 px-3 align-top">
                                      {match.tor_subject ? (
                                        <div className="bg-amber-50/90 border border-amber-200 rounded p-1.5">
                                          <div className="font-semibold text-amber-950 text-[11px]">
                                            {match.tor_subject.code} - {match.tor_subject.title}
                                          </div>
                                          <div className="text-amber-800 text-[10px] mt-0.5 flex items-center gap-1.5">
                                            <span>Units: <strong>{match.tor_subject.units || 0}u</strong></span>
                                            <span>·</span>
                                            <span>Grade: <strong>{match.tor_subject.grade || 'Passed'}</strong></span>
                                          </div>
                                        </div>
                                      ) : match.work_experience ? (
                                        <div className="bg-purple-50/90 border border-purple-200 rounded p-1.5">
                                          <div className="font-semibold text-purple-950 text-[11px]">
                                            {match.work_experience.job_title}
                                          </div>
                                          <div className="text-purple-800 text-[10px] mt-0.5">
                                            {match.work_experience.company_name} ({match.work_experience.years || 0} yrs)
                                          </div>
                                        </div>
                                      ) : match.certificate_valuation ? (
                                        <div className="bg-orange-50/90 border border-orange-200 rounded p-1.5">
                                          <div className="font-semibold text-orange-950 text-[11px]">
                                            {match.certificate_valuation.certificate_title}
                                          </div>
                                          <div className="text-orange-800 text-[10px] mt-0.5">
                                            {match.certificate_valuation.issuer_name}
                                            {' · '}
                                            {match.certificate_valuation.contact_hours} contact hours
                                          </div>
                                          {certificateDocument?.file_available !== false && certificateDocument && (
                                            <button
                                              type="button"
                                              onClick={() => openDocumentPreview(certificateDocument)}
                                              className="mt-1 inline-flex items-center gap-1 text-[10px] font-medium text-orange-800 hover:text-orange-950"
                                            >
                                              <Eye className="h-3 w-3" />
                                              View certificate
                                            </button>
                                          )}
                                        </div>
                                      ) : (
                                        <span className="text-gray-400 italic text-[11px]">None</span>
                                      )}
                                    </td>
                                    <td className="py-2.5 px-2 align-middle text-center font-bold text-gray-800 text-xs">
                                      {match.curriculum_subject?.units || 0}u
                                    </td>
                                    <td className="py-2.5 px-2 align-middle text-center">
                                      <Badge variant="outline" className={`text-[10px] font-medium px-1.5 py-0.5 ${match.source === 'tor' ? 'border-amber-300 text-amber-800 bg-amber-50' : match.source === 'certification' ? 'border-orange-300 text-orange-800 bg-orange-50' : 'border-purple-300 text-purple-800 bg-purple-50'}`}>
                                        {match.source === 'tor' ? 'TOR' : match.source === 'certification' ? 'Certificate' : 'Work'}
                                      </Badge>
                                    </td>
                                    <td className="py-2.5 px-2 align-middle text-center">
                                      <div className="flex items-center justify-center gap-1">
                                        {isEvaluator && (
                                          <>
                                            <Button
                                              size="sm"
                                              variant="outline"
                                              className="h-6 px-2 text-[11px] text-blue-700 bg-blue-50 hover:bg-blue-100 border-blue-200 font-medium flex items-center gap-1"
                                              onClick={() => setBrowseModalTarget({ match })}
                                              title="Browse and change BSIT curriculum course"
                                            >
                                              <BookOpen className="w-3 h-3 text-blue-600" />
                                              Browse / Edit
                                            </Button>
                                            <Button
                                              size="sm"
                                              variant="outline"
                                              className="h-6 px-1.5 text-[11px] text-red-700 bg-red-50 hover:bg-red-100 border-red-200 font-medium"
                                              onClick={() => setRemoveMatchId(match.id)}
                                              title="Remove match"
                                            >
                                              <Trash2 className="w-3 h-3 text-red-600" />
                                            </Button>
                                          </>
                                        )}
                                      </div>
                                    </td>
                                  </tr>
                                  );
                                })}
                              </tbody>
                            </table>
                          </div>
                        )}
                      </div>

                      {/* Rejected Subjects Table */}
                      {rejectedMatchesList.length > 0 && (
                        <div className="rounded-xl border border-red-200 bg-red-50/60 p-4">
                          <div className="mb-2.5 flex items-center justify-between flex-wrap gap-2">
                            <h4 className="font-semibold text-red-950 flex items-center gap-1.5 text-sm">
                              <XCircle className="w-4 h-4 text-red-600" />
                              Rejected Subjects ({rejectedMatchesList.length})
                            </h4>
                            <span className="text-xs text-red-800 bg-red-100/90 px-2 py-0.5 rounded-full font-medium">
                              Not Credited
                            </span>
                          </div>

                          <div
                            className="overflow-x-auto border border-red-200 rounded-lg bg-white shadow-2xs table-scroll"
                            style={{ maxHeight: '260px', overflowY: 'auto' }}
                          >
                            <table className="w-full text-xs">
                              <thead className="bg-red-100/80 border-b border-red-200 text-red-950 font-semibold uppercase tracking-wider text-[11px] sticky top-0 z-10">
                                <tr>
                                  <th className="text-left py-2.5 px-3 w-[30%]">Applicant Subject</th>
                                  <th className="text-left py-2.5 px-3 w-[45%]">Reason</th>
                                  <th className="text-center py-2.5 px-2 w-[25%]">Action</th>
                                </tr>
                              </thead>
                              <tbody className="divide-y divide-red-100/70">
                                {rejectedMatchesList.map((match) => (
                                  <tr key={match.id} className="hover:bg-red-50/40 transition-colors">
                                    <td className="py-2.5 px-3 align-top">
                                      {match.tor_subject ? (
                                        <>
                                          {/* Primary: Applicant's scanned TOR subject — bold maroon */}
                                          <div className="font-mono font-bold text-[#7a1e2b] text-xs">{match.tor_subject.code}</div>
                                          <div className="text-[11px] text-gray-800 font-medium leading-tight mt-0.5">{match.tor_subject.title}</div>
                                          {/* Secondary: which BSIT subject it was matched to */}
                                          {match.curriculum_subject && (
                                            <div className="mt-1 text-[10px] text-gray-400 italic">
                                              → attempted: {match.curriculum_subject.code} — {match.curriculum_subject.title}
                                            </div>
                                          )}
                                        </>
                                      ) : match.curriculum_subject ? (
                                        <>
                                          <div className="font-mono font-bold text-[#7a1e2b] text-xs">{match.curriculum_subject.code}</div>
                                          <div className="text-[11px] text-gray-800 font-medium leading-tight mt-0.5">{match.curriculum_subject.title}</div>
                                        </>
                                      ) : (
                                        <div className="text-[11px] text-gray-400">N/A</div>
                                      )}
                                    </td>
                                    <td className="py-2.5 px-3 align-top text-[11px] text-red-900 italic">
                                      {match.evaluator_note || 'Rejected by evaluator'}
                                    </td>
                                    <td className="py-2.5 px-2 align-middle text-center">
                                      {isEvaluator && (
                                        <Button
                                          size="sm"
                                          variant="outline"
                                          className="h-6 px-2 text-[11px] text-blue-700 bg-blue-50 hover:bg-blue-100 border-blue-200 font-medium"
                                          onClick={() => setBrowseModalTarget({ match })}
                                        >
                                          Reconsider
                                        </Button>
                                      )}
                                    </td>
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          </div>
                        </div>
                      )}
                    </div>

                    <div className="pt-2">
                      <label className="text-xs font-semibold text-gray-700 block mb-1">
                        Department Chair Notes & Endorsement:
                      </label>
                      <Textarea
                        placeholder="Add remarks or notes for official accreditation records..."
                        value={evaluatorNote}
                        onChange={(e) => setEvaluatorNote(e.target.value)}
                        readOnly={!isEvaluator}
                        rows={2}
                        className="text-xs mb-3"
                        data-testid="evaluator-note-input"
                      />
                    </div>

                    <div className="flex gap-2 flex-wrap pt-2 border-t border-gray-200">
                      <Button 
                        onClick={openFinalizeDialog}
                        disabled={actioning || approvedMatchesList.length === 0}
                        className="bg-emerald-600 hover:bg-emerald-700 text-white text-xs h-8 px-4 flex items-center font-medium shadow-2xs"
                        data-testid="finalize-btn"
                      >
                        {actioning ? <Loader2 className="w-3.5 h-3.5 mr-1.5 animate-spin" /> : <CheckCircle2 className="w-3.5 h-3.5 mr-1.5" />}
                        Finalize Accreditation ({totalApprovedUnits} Units)
                      </Button>
                      <Button 
                        onClick={openRejectAppDialog}
                        disabled={actioning}
                        variant="outline"
                        className="border-red-300 text-red-600 hover:bg-red-50 text-xs h-8 px-3"
                        data-testid="reject-btn"
                      >
                        <XCircle className="w-3.5 h-3.5 mr-1" />
                        Reject Application
                      </Button>
                    </div>
                  </Card>
                )}
              </div>
            </div>
          </>
        )}
      </div>

      {/* Document Preview Modal */}
      <DocumentPreviewModal 
        document={previewDoc} 
        open={!!previewDoc} 
        focusSubject={previewFocus}
        onClose={() => {
          setPreviewDoc(null);
          setPreviewFocus(null);
        }} 
      />

      {/* TOR Evidence Modal */}
      <Dialog open={!!torEvidenceMatch} onOpenChange={(open) => !open && setTorEvidenceMatch(null)}>
        <DialogContent className="max-w-2xl max-h-[85vh] overflow-auto" data-testid="tor-evidence-modal">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <FileText className="w-5 h-5 text-maroon" />
              TOR Subject Evidence
            </DialogTitle>
          </DialogHeader>

          {torEvidenceMatch?.match && (
            <div className="space-y-4">
              <div className="rounded-lg border border-gray-200 bg-gray-50 p-4">
                <div className="text-sm font-semibold text-gray-700 mb-2">Matched Subject</div>
                <div className="text-sm text-gray-900">
                  {torEvidenceMatch.match.tor_subject?.code} - {torEvidenceMatch.match.tor_subject?.title}
                </div>
                <div className="mt-2 text-xs text-gray-600">
                  Applicant Grade: <span className="font-semibold text-gray-800">{torEvidenceMatch.match.tor_subject?.grade || 'N/A'}</span>
                </div>
              </div>

              <div className="rounded-lg border border-maroon/20 bg-maroon/5 p-4">
                <div className="text-sm font-semibold text-maroon mb-2">Why This Subject Matched</div>
                <div className="space-y-1.5">
                  {getDetailedTorMatchExplanation(torEvidenceMatch).map((line, index) => (
                    <p key={index} className="text-xs text-gray-700 leading-5">
                      {line}
                    </p>
                  ))}
                </div>
              </div>

              <div className="rounded-lg border border-gray-200 p-4">
                <div className="text-sm font-semibold text-gray-700 mb-2">TOR Document Proof</div>
                <div className="space-y-3">
                  {torEvidenceMatch.evidence && torEvidenceMatch.evidence.length > 0 ? (
                    torEvidenceMatch.evidence.map((item) => (
                      <div key={item.doc.id} className="rounded-md border border-gray-200 p-3">
                        <div className="flex items-start justify-between gap-3">
                          <div className="min-w-0">
                            <div className="text-sm font-medium text-gray-800 truncate">{item.doc.file_name}</div>
                            <div className="text-xs text-gray-500 mt-1">
                              OCR: {item.doc.ocr_status || 'unknown'}
                            </div>
                          </div>
                          <Button
                            size="sm"
                            variant="outline"
                            onClick={() => openDocumentPreview(item.doc, {
                              code: torEvidenceMatch.match?.tor_subject?.code || '',
                              title: torEvidenceMatch.match?.tor_subject?.title || '',
                              grade: torEvidenceMatch.match?.tor_subject?.grade || '',
                            })}
                          >
                            <Eye className="w-3 h-3 mr-1" />
                            Preview
                          </Button>
                        </div>
                      </div>
                    ))
                  ) : (
                    <div className="text-sm text-gray-500">No parsed TOR evidence found for this subject yet.</div>
                  )}
                </div>
              </div>
            </div>
          )}
        </DialogContent>
      </Dialog>

      {/* Remove Match Modal */}
      <Dialog
        open={!!removeMatchId}
        onOpenChange={(open) => !open && setRemoveMatchId(null)}
      >
        <DialogContent className="max-w-md" data-testid="remove-match-modal">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-red-700">
              <Trash2 className="w-5 h-5 text-red-600" />
              Remove Subject Match?
            </DialogTitle>
          </DialogHeader>
          
          {(() => {
            const matchToRemove = matches.find(m => m.id === removeMatchId);
            if (!matchToRemove) return null;
            return (
              <div className="space-y-3 py-2">
                <p className="text-sm text-gray-600">
                  Are you sure you want to remove this match? The BSIT curriculum subject will return to uncredited status, and the applicant's evidence will become available again.
                </p>
                <div className="p-3 bg-red-50/80 border border-red-200 rounded-lg text-xs space-y-1.5">
                  <div>
                    <span className="font-semibold text-red-950">BSIT Subject:</span>{' '}
                    <span className="font-mono font-bold text-red-700">{matchToRemove.curriculum_subject?.code}</span> - {matchToRemove.curriculum_subject?.title} ({matchToRemove.curriculum_subject?.units}u)
                  </div>
                  <div>
                    <span className="font-semibold text-red-950">Matched Evidence:</span>{' '}
                    {matchToRemove.tor_subject ? (
                      <span className="text-amber-900 font-medium">
                        {matchToRemove.tor_subject.code} - {matchToRemove.tor_subject.title} ({matchToRemove.tor_subject.units}u)
                      </span>
                    ) : matchToRemove.work_experience ? (
                      <span className="text-purple-900 font-medium">
                        {matchToRemove.work_experience.job_title} at {matchToRemove.work_experience.company_name} ({matchToRemove.work_experience.years} yrs)
                      </span>
                    ) : (
                      <span className="italic text-gray-500">None</span>
                    )}
                  </div>
                </div>
              </div>
            );
          })()}

          <DialogFooter className="gap-2 sm:gap-0">
            <Button variant="outline" onClick={() => setRemoveMatchId(null)} disabled={actioning}>
              Cancel
            </Button>
            <Button
              onClick={handleRemoveMatch}
              className="bg-red-600 hover:bg-red-700 text-white"
              disabled={actioning}
              data-testid="confirm-remove-match-btn"
            >
              {actioning ? <Loader2 className="w-4 h-4 mr-2 animate-spin" /> : null}
              {actioning ? 'Removing...' : 'Confirm Remove'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Unified Curriculum Browser Modal for Matching & Editing */}
      <CurriculumMatchModal
        open={!!browseModalTarget}
        onClose={() => setBrowseModalTarget(null)}
        subject={browseModalTarget?.subject}
        match={browseModalTarget?.match}
        workExperience={browseModalTarget?.workExperience}
        availableCurriculum={availableCurriculumSubjects}
        applicationId={application?.id}
        onMatched={() => {
          setBrowseModalTarget(null);
          loadData();
        }}
      />

      {/* Reject Dialog */}
      <Dialog
        open={rejectDialogOpen}
        onOpenChange={(open) => {
          setRejectDialogOpen(open);
          if (!open) {
            setRejectMatchId(null);
            setRejectReason('');
          }
        }}
      >
        <DialogContent className="max-w-xl" data-testid="reject-reason-modal">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-red-700">
              <XCircle className="w-5 h-5" />
              Reason for Rejecting
            </DialogTitle>
          </DialogHeader>

          <div className="space-y-3">
            <p className="text-sm text-gray-600">
              Enter a short reason why this subject match is being rejected. This note will be recorded for evaluation records.
            </p>

            <div className="space-y-1">
              <label className="text-xs font-semibold text-gray-700">Quick Reason Presets:</label>
              <div className="flex flex-wrap gap-1.5">
                {[
                  'Insufficient units (applicant units < curriculum requirement)',
                  'Course syllabus does not align with BSIT curriculum competencies',
                  'Grade does not meet the minimum passing crediting requirement',
                  'Incomplete course syllabus documentation / missing proof'
                ].map((preset, idx) => (
                  <button
                    key={idx}
                    type="button"
                    className="text-[11px] bg-red-50 hover:bg-red-100 text-red-800 border border-red-200 rounded px-2 py-1 transition-colors text-left"
                    onClick={() => setRejectReason(preset)}
                  >
                    + {preset}
                  </button>
                ))}
              </div>
            </div>

            <Textarea
              value={rejectReason}
              onChange={(e) => setRejectReason(e.target.value)}
              placeholder="Type reason or select a preset above..."
              className="min-h-[100px] text-xs"
              data-testid="reject-reason-input"
            />
          </div>

          <DialogFooter className="gap-2 sm:gap-0">
            <Button
              type="button"
              variant="outline"
              onClick={() => setRejectDialogOpen(false)}
              disabled={actioning}
            >
              Cancel
            </Button>
            <Button
              type="button"
              onClick={submitRejectMatch}
              className="bg-red-600 hover:bg-red-700 text-white"
              disabled={actioning}
              data-testid="submit-reject-reason"
            >
              {actioning ? 'Saving...' : 'Reject Subject'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Disregard Unmatched Subject Dialog */}
      <Dialog
        open={disregardDialogOpen}
        onOpenChange={(open) => {
          if (!open) {
            setDisregardDialogOpen(false);
            setDisregardSubject(null);
            setDisregardReason('');
          }
        }}
      >
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-red-800">
              <XCircle className="w-5 h-5 text-red-600" />
              Disregard Subject
            </DialogTitle>
          </DialogHeader>

          <div className="space-y-3">
            {disregardSubject && (
              <div className="bg-red-50 border border-red-200 rounded-lg px-3 py-2">
                <div className="font-mono font-bold text-[#7a1e2b] text-sm">{disregardSubject.code}</div>
                <div className="text-xs text-gray-700 mt-0.5">{disregardSubject.title}</div>
                <div className="text-[11px] text-gray-500 mt-0.5">{disregardSubject.units || 0} units · {disregardSubject.term_label || ''}</div>
              </div>
            )}

            <p className="text-xs text-gray-600">
              This subject has no applicable BSIT curriculum equivalent. Disregarding will move it out of the Unmatched list and record it under
              <strong> Rejected Subjects</strong>.
            </p>

            <div className="space-y-1">
              <label className="text-xs font-semibold text-gray-700">Quick Presets:</label>
              <div className="flex flex-wrap gap-1.5">
                {[
                  'Not applicable to any BSIT curriculum subject',
                  'General education subject with no BSIT equivalent',
                  'Religious / PE subject not credited in BSIT program',
                  'Duplicate or remedial subject — not creditable',
                ].map((preset, idx) => (
                  <button
                    key={idx}
                    type="button"
                    className="text-[11px] bg-red-50 hover:bg-red-100 text-red-800 border border-red-200 rounded px-2 py-1 transition-colors text-left"
                    onClick={() => setDisregardReason(preset)}
                  >
                    + {preset}
                  </button>
                ))}
              </div>
            </div>

            <Textarea
              value={disregardReason}
              onChange={(e) => setDisregardReason(e.target.value)}
              placeholder="Optional: type a reason or select a preset above..."
              className="min-h-[80px] text-xs"
            />
          </div>

          <DialogFooter className="gap-2 sm:gap-0">
            <Button
              type="button"
              variant="outline"
              onClick={() => setDisregardDialogOpen(false)}
              disabled={disregarding}
            >
              Cancel
            </Button>
            <Button
              type="button"
              onClick={submitDisregard}
              className="bg-red-700 hover:bg-red-800 text-white"
              disabled={disregarding}
            >
              {disregarding ? <><Loader2 className="w-3.5 h-3.5 mr-1.5 animate-spin" />Disregarding...</> : 'Disregard Subject'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Finalize Accreditation Custom Confirmation Modal */}
      <Dialog open={finalizeDialogOpen} onOpenChange={setFinalizeDialogOpen}>
        <DialogContent className="max-w-md sm:max-w-lg p-0 overflow-hidden border-0 shadow-2xl rounded-2xl">
          {/* Header Accent Bar with CIT-U Maroon & Gold */}
          <div className="h-2 bg-gradient-to-r from-[#7a1e2b] via-[#9e2a3b] to-[#d4af37]" />

          <div className="p-6 space-y-5">
            <div className="flex items-start gap-3.5">
              <div className="w-12 h-12 rounded-2xl bg-emerald-50 border border-emerald-200 flex items-center justify-center text-emerald-600 flex-shrink-0 shadow-xs">
                <CheckCircle2 className="w-6 h-6 text-emerald-600" />
              </div>
              <div className="space-y-1">
                <DialogTitle className="text-lg font-bold text-gray-900">
                  Finalize Accreditation
                </DialogTitle>
                <p className="text-xs text-gray-500">
                  Review and confirm the accreditation records for this applicant.
                </p>
              </div>
            </div>

            {/* Applicant & Program Info Card */}
            <div className="bg-slate-50 border border-slate-200/80 rounded-xl p-3.5 space-y-2">
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <div className="text-xs text-gray-500 font-medium">Applicant:</div>
                <div className="text-xs font-bold text-gray-900">
                  {application?.applicant?.full_name || 
                    `${application?.applicant?.first_name || ''} ${application?.applicant?.last_name || ''}`.trim() || 'Demo Applicant'}
                </div>
              </div>
              <div className="flex items-center justify-between gap-2 flex-wrap border-t border-slate-200/60 pt-2">
                <div className="text-xs text-gray-500 font-medium">Degree Program:</div>
                <Badge variant="outline" className="text-[11px] font-semibold text-[#7a1e2b] border-[#7a1e2b]/20 bg-rose-50/50">
                  {application?.program?.name || 'BS Information Technology'}
                </Badge>
              </div>
            </div>

            {/* Credited Summary Stats Grid */}
            <div className="grid grid-cols-2 gap-3">
              <div className="bg-emerald-50/80 border border-emerald-200 rounded-xl p-3 text-center">
                <div className="flex items-center justify-center gap-1.5 text-emerald-800 text-xs font-medium mb-1">
                  <BookOpen className="w-3.5 h-3.5 text-emerald-600" />
                  Accredited Courses
                </div>
                <div className="text-2xl font-extrabold text-emerald-700">
                  {approvedMatchesList.length}
                </div>
                <div className="text-[10px] text-emerald-600/90 font-medium mt-0.5">
                  Subjects Approved
                </div>
              </div>

              <div className="bg-amber-50/80 border border-amber-200 rounded-xl p-3 text-center">
                <div className="flex items-center justify-center gap-1.5 text-amber-800 text-xs font-medium mb-1">
                  <Award className="w-3.5 h-3.5 text-amber-600" />
                  Total Units
                </div>
                <div className="text-2xl font-extrabold text-amber-800">
                  {totalApprovedUnits}
                </div>
                <div className="text-[10px] text-amber-700/90 font-medium mt-0.5">
                  Units Credited
                </div>
              </div>
            </div>

            {/* Informational Callout */}
            <div className="bg-blue-50/70 border border-blue-200/80 rounded-xl p-3 text-xs text-blue-900 flex items-start gap-2.5">
              <Sparkles className="w-4 h-4 text-blue-600 flex-shrink-0 mt-0.5" />
              <p className="leading-relaxed text-blue-800 text-[11.5px]">
                Finalizing will officially record these <strong>{approvedMatchesList.length} accredited subjects</strong>, generate the official ETEEAP accreditation report, and lock the evaluation.
              </p>
            </div>

            {/* Evaluator Remarks Preview / Edit */}
            <div className="space-y-1.5">
              <label className="text-xs font-semibold text-gray-700 flex items-center justify-between">
                <span>Evaluator Remarks / Note (Optional):</span>
                <span className="text-[10px] text-gray-400 font-normal">Included in official record</span>
              </label>
              <Textarea
                value={evaluatorNote}
                onChange={(e) => setEvaluatorNote(e.target.value)}
                placeholder="Enter any official evaluator remarks or notes..."
                className="text-xs min-h-[70px] resize-none"
              />
            </div>
          </div>

          {/* Footer Actions */}
          <div className="bg-gray-50 border-t border-gray-200/80 px-6 py-3.5 flex items-center justify-end gap-2.5">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => setFinalizeDialogOpen(false)}
              disabled={actioning}
              className="text-xs h-9 px-4 text-gray-600 border-gray-300 hover:bg-gray-100"
            >
              Cancel
            </Button>
            <Button
              type="button"
              size="sm"
              onClick={confirmFinalize}
              disabled={actioning}
              className="bg-emerald-600 hover:bg-emerald-700 text-white text-xs h-9 px-5 font-semibold flex items-center gap-1.5 shadow-sm transition-all"
              data-testid="confirm-finalize-modal-btn"
            >
              {actioning ? (
                <>
                  <Loader2 className="w-3.5 h-3.5 animate-spin mr-1" />
                  Finalizing Accreditation...
                </>
              ) : (
                <>
                  <CheckCircle2 className="w-3.5 h-3.5 mr-1" />
                  Confirm & Finalize
                </>
              )}
            </Button>
          </div>
        </DialogContent>
      </Dialog>

      {/* Reject Application Custom Confirmation Modal */}
      <Dialog open={rejectAppDialogOpen} onOpenChange={setRejectAppDialogOpen}>
        <DialogContent className="max-w-md p-0 overflow-hidden border-0 shadow-2xl rounded-2xl">
          <div className="h-2 bg-gradient-to-r from-red-500 to-rose-600" />
          <div className="p-6 space-y-4">
            <div className="flex items-start gap-3.5">
              <div className="w-11 h-11 rounded-2xl bg-red-50 border border-red-200 flex items-center justify-center text-red-600 flex-shrink-0 shadow-xs">
                <AlertTriangle className="w-5 h-5 text-red-600" />
              </div>
              <div className="space-y-1">
                <DialogTitle className="text-base font-bold text-gray-900">
                  Reject Application
                </DialogTitle>
                <p className="text-xs text-gray-500">
                  Are you sure you want to reject this entire application?
                </p>
              </div>
            </div>

            <div className="bg-red-50/70 border border-red-200/80 rounded-xl p-3 text-xs text-red-800 leading-relaxed">
              This will update the application status to <strong>Rejected</strong> and notify the applicant.
            </div>

            <div className="space-y-1.5">
              <label className="text-xs font-semibold text-gray-700">Reason for Rejection (Optional):</label>
              <Textarea
                value={evaluatorNote}
                onChange={(e) => setEvaluatorNote(e.target.value)}
                placeholder="State the reason for rejecting this application..."
                className="text-xs min-h-[70px] resize-none"
              />
            </div>
          </div>

          <div className="bg-gray-50 border-t border-gray-200/80 px-6 py-3.5 flex items-center justify-end gap-2.5">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => setRejectAppDialogOpen(false)}
              disabled={actioning}
              className="text-xs h-9 px-4 text-gray-600 border-gray-300"
            >
              Cancel
            </Button>
            <Button
              type="button"
              size="sm"
              onClick={confirmRejectApp}
              disabled={actioning}
              className="bg-red-600 hover:bg-red-700 text-white text-xs h-9 px-5 font-semibold flex items-center gap-1.5 shadow-sm"
            >
              {actioning ? (
                <>
                  <Loader2 className="w-3.5 h-3.5 animate-spin mr-1" />
                  Rejecting...
                </>
              ) : (
                <>
                  <XCircle className="w-3.5 h-3.5 mr-1" />
                  Confirm Rejection
                </>
              )}
            </Button>
          </div>
        </DialogContent>
      </Dialog>

      {/* Reopen Application Custom Confirmation Modal */}
      <Dialog open={reopenDialogOpen} onOpenChange={setReopenDialogOpen}>
        <DialogContent className="max-w-md p-0 overflow-hidden border-0 shadow-2xl rounded-2xl">
          <div className="h-2 bg-gradient-to-r from-amber-400 to-amber-600" />
          <div className="p-6 space-y-4">
            <div className="flex items-start gap-3.5">
              <div className="w-11 h-11 rounded-2xl bg-amber-50 border border-amber-200 flex items-center justify-center text-amber-700 flex-shrink-0 shadow-xs">
                <RotateCcw className="w-5 h-5 text-amber-700" />
              </div>
              <div className="space-y-1">
                <DialogTitle className="text-base font-bold text-gray-900">
                  Reopen Application
                </DialogTitle>
                <p className="text-xs text-gray-500">
                  Reopen this application for further evaluation and editing.
                </p>
              </div>
            </div>

            <div className="bg-amber-50/70 border border-amber-200/80 rounded-xl p-3 text-xs text-amber-800 leading-relaxed">
              Moving this application back to <strong>Under Review</strong> will unlock match modifications, allowing you to add, edit, or adjust accredited subjects.
            </div>
          </div>

          <div className="bg-gray-50 border-t border-gray-200/80 px-6 py-3.5 flex items-center justify-end gap-2.5">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => setReopenDialogOpen(false)}
              disabled={actioning}
              className="text-xs h-9 px-4 text-gray-600 border-gray-300"
            >
              Cancel
            </Button>
            <Button
              type="button"
              size="sm"
              onClick={confirmReopen}
              disabled={actioning}
              className="bg-amber-600 hover:bg-amber-700 text-white text-xs h-9 px-5 font-semibold flex items-center gap-1.5 shadow-sm"
            >
              {actioning ? (
                <>
                  <Loader2 className="w-3.5 h-3.5 animate-spin mr-1" />
                  Reopening...
                </>
              ) : (
                <>
                  <RotateCcw className="w-3.5 h-3.5 mr-1" />
                  Reopen for Review
                </>
              )}
            </Button>
          </div>
        </DialogContent>
      </Dialog>

      {/* Applicant Summary Modal */}
      <Dialog open={summaryOpen} onOpenChange={setSummaryOpen}>
        <DialogContent className="max-w-2xl max-h-[85vh] overflow-auto" data-testid="applicant-summary-modal">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <Briefcase className="w-5 h-5 text-maroon" />
              Applicant Summary
            </DialogTitle>
          </DialogHeader>

          {appSummary && (
            <div className="space-y-4">
              <div className="rounded-lg border border-gray-200 bg-gray-50 p-4">
                <div className="text-sm font-semibold text-gray-700 mb-2">Summary</div>
                <p className="text-sm text-gray-800 leading-6">{appSummary.summary}</p>
              </div>

              {appSummary.highlights && appSummary.highlights.length > 0 && (
                <div className="rounded-lg border border-gray-200 p-4">
                  <div className="text-sm font-semibold text-gray-700 mb-2">Highlights</div>
                  <ul className="list-disc list-inside text-sm text-gray-700 space-y-1">
                    {appSummary.highlights.map((item, index) => (
                      <li key={index}>{item}</li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          )}
        </DialogContent>
      </Dialog>
      {/* Split-Screen Certificate Screening Drawer */}
      <CertificateInspectionDrawer
        open={certDrawerOpen}
        application={application}
        onClose={() => {
          setCertDrawerOpen(false);
          loadData();
        }}
        onCreditApplied={() => {
          loadData();
        }}
      />
    </div>
  );
};

/* --- EXACT MATCH CARD COMPONENT --- */
const SubjectMatchCard = ({
  subject,
  match,
  onApprove,
  onReject,
  getConfidenceColor,
  disabled,
  documents,
  onOpenTorEvidence,
  onBrowseModal,
  onRemoveMatch,
  isApproving
}) => {
  if (!match || !match.curriculum_subject) return null;

  const isApproved = match.status === 'approved';
  const isPending = match.status === 'pending';
  const isRejected = match.status === 'rejected';

  return (
    <div className="border border-gray-200 rounded-lg p-4 bg-white shadow-2xs space-y-3">
      {/* Top Header Row: Badges on Left, Actions on Right */}
      <div className="flex items-center justify-between gap-3 flex-wrap">
        <div className="flex items-center gap-2 flex-wrap">
          <Badge className={getConfidenceColor(match.confidence)}>
            {match.confidence ? match.confidence.toFixed(0) : 100}%
          </Badge>

          <Badge variant="outline" className="text-xs">
            <FileText className="w-3 h-3 mr-1" /> TOR
          </Badge>

          {isApproved && (
            <Badge className="bg-emerald-100 text-emerald-800 text-xs font-semibold">
              Approved
            </Badge>
          )}
          {isPending && (
            <Badge className="bg-amber-100 text-amber-800 text-xs font-semibold">
              Pending Review
            </Badge>
          )}
          {isRejected && (
            <Badge className="bg-red-100 text-red-800 text-xs font-semibold">
              Rejected
            </Badge>
          )}
        </div>

        {/* Action Buttons */}
        {!disabled && (
          <div className="flex items-center gap-2 flex-wrap ml-auto">
            {isPending && (
              <>
                <button
                  type="button"
                  onClick={() => onApprove(match.id)}
                  disabled={isApproving}
                  className="inline-flex items-center gap-1 text-xs font-semibold text-emerald-600 hover:text-emerald-700 hover:bg-emerald-50 px-2 py-1 rounded transition-colors disabled:opacity-60 disabled:cursor-not-allowed"
                >
                  {isApproving ? (
                    <>
                      <Loader2 className="w-3.5 h-3.5 animate-spin text-emerald-600" />
                      Approving...
                    </>
                  ) : (
                    <>
                      <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600" />
                      Approve
                    </>
                  )}
                </button>
                <button
                  type="button"
                  onClick={() => onReject(match.id)}
                  disabled={isApproving}
                  className="inline-flex items-center gap-1 text-xs font-semibold text-red-600 hover:text-red-700 hover:bg-red-50 px-2 py-1 rounded transition-colors disabled:opacity-60"
                >
                  <XCircle className="w-3.5 h-3.5 text-red-600" />
                  Reject
                </button>
              </>
            )}

            {isApproved && (
              <button
                type="button"
                onClick={() => onRemoveMatch(match.id)}
                className="inline-flex items-center gap-1 text-xs font-medium text-red-600 hover:text-red-700 hover:bg-red-50 px-2 py-1 rounded transition-colors"
                title="Remove match"
              >
                <Trash2 className="w-3 h-3 text-red-600" />
                Remove
              </button>
            )}

            {/* Browse / Change Match Button */}
            <Button
              size="sm"
              variant="outline"
              className="border-blue-300 text-blue-700 hover:bg-blue-50 h-7 text-xs px-2.5 flex items-center gap-1 font-medium transition-colors"
              onClick={() => onBrowseModal && onBrowseModal({ subject, match })}
              title="Browse BSIT curriculum courses to change match"
            >
              <BookOpen className="w-3.5 h-3.5 text-blue-600 mr-0.5" />
              Browse / Change Match
            </Button>
          </div>
        )}
      </div>

      {/* Blue Box: BSIT Curriculum */}
      <div className="p-3 bg-blue-50/80 border border-blue-200 rounded-lg">
        <div className="text-xs font-semibold text-blue-700 mb-1">BSIT Curriculum:</div>
        <div className="text-sm font-semibold text-gray-900">
          <span>{match.curriculum_subject.code}</span>
          <span className="ml-2 font-normal text-gray-800">{match.curriculum_subject.title}</span>
          <span className="ml-1.5 text-xs text-gray-600 font-normal">({match.curriculum_subject.units}u)</span>
        </div>
      </div>

      {/* Amber Box: Applicant's TOR Subject */}
      <div className="p-3 bg-amber-50/80 border border-amber-200 rounded-lg">
        <div className="text-xs font-semibold text-amber-800 mb-1">Applicant's TOR Subject:</div>
        <div className="text-xs font-semibold text-gray-900">
          <span>{subject.code}</span>
          <span className="ml-2 font-normal text-gray-800">{subject.title}</span>
          {subject.units ? <span className="ml-1.5 text-gray-600 font-normal">({subject.units}u)</span> : null}
          {subject.grade ? <span className="ml-2 font-semibold text-amber-900">[Grade: {subject.grade}]</span> : null}
        </div>
      </div>

      {/* Evidence and Rationale Button */}
      {match && onOpenTorEvidence && (
        <div className="flex items-center justify-between text-xs pt-1">
          <button
            type="button"
            onClick={() => onOpenTorEvidence(match)}
            className="text-maroon hover:underline flex items-center gap-1 font-medium"
          >
            <Eye className="w-3 h-3" />
            View Matching Evidence & Document Proof
          </button>
          {match.matching_reason && (
            <span className="text-gray-500 text-[11px] truncate max-w-[280px]">
              {match.matching_reason}
            </span>
          )}
        </div>
      )}
    </div>
  );
};

/* --- WORK MATCH CARD COMPONENT --- */
const WorkMatchCard = ({
  match,
  onApprove,
  onReject,
  getConfidenceColor,
  disabled,
  onBrowseModal,
  onRemoveMatch,
  isApproving
}) => {
  const isApproved = match && match.status === 'approved';
  const isPending = match && match.status === 'pending';
  const isRejected = match && match.status === 'rejected';

  return (
    <div className="border border-gray-200 rounded-lg p-4 bg-white shadow-2xs space-y-3">
      {/* Top Header Row */}
      <div className="flex items-center justify-between gap-3 flex-wrap">
        <div className="flex items-center gap-2">
          <Badge className={getConfidenceColor(match.confidence)}>
            {match.confidence.toFixed(0)}%
          </Badge>
          <Badge variant="outline" className="text-xs border-purple-200 bg-purple-50 text-purple-700">
            <Briefcase className="w-3 h-3 mr-1 text-purple-600" /> Work
          </Badge>
          {isApproved && (
            <Badge className="bg-emerald-100 text-emerald-800 text-xs font-semibold">
              Approved
            </Badge>
          )}
          {isRejected && (
            <Badge className="bg-red-100 text-red-800 text-xs font-semibold">
              Rejected
            </Badge>
          )}
        </div>

        {!disabled && (
          <div className="flex items-center gap-2 ml-auto flex-wrap">
            {isPending && (
              <>
                <button
                  type="button"
                  onClick={() => onApprove(match.id)}
                  disabled={isApproving}
                  className="inline-flex items-center gap-1 text-xs font-semibold text-emerald-600 hover:text-emerald-700 hover:bg-emerald-50 px-2 py-1 rounded transition-colors disabled:opacity-60 disabled:cursor-not-allowed"
                >
                  {isApproving ? (
                    <>
                      <Loader2 className="w-3.5 h-3.5 animate-spin text-emerald-600" />
                      Approving...
                    </>
                  ) : (
                    <>
                      <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600" />
                      Approve
                    </>
                  )}
                </button>
                <button
                  type="button"
                  onClick={() => onReject(match.id)}
                  disabled={isApproving}
                  className="inline-flex items-center gap-1 text-xs font-semibold text-red-600 hover:text-red-700 hover:bg-red-50 px-2 py-1 rounded transition-colors disabled:opacity-60"
                >
                  <XCircle className="w-3.5 h-3.5 text-red-600" />
                  Reject
                </button>
              </>
            )}

            {isApproved && (
              <button
                type="button"
                onClick={() => onRemoveMatch(match.id)}
                className="inline-flex items-center gap-1 text-xs font-medium text-red-600 hover:text-red-700 hover:bg-red-50 px-2 py-1 rounded transition-colors"
                title="Remove match"
              >
                <Trash2 className="w-3 h-3 text-red-600" />
                Remove
              </button>
            )}

            {/* Browse / Change Match Button */}
            <Button
              size="sm"
              variant="outline"
              className="border-purple-300 text-purple-700 hover:bg-purple-50 h-7 text-xs px-2.5 flex items-center gap-1 font-medium transition-colors"
              onClick={() => onBrowseModal && onBrowseModal({ match })}
              title="Browse BSIT curriculum courses to change match"
            >
              <BookOpen className="w-3.5 h-3.5 text-purple-600 mr-0.5" />
              Browse / Change Match
            </Button>
          </div>
        )}
      </div>

      <div className="p-3 bg-blue-50/80 border border-blue-200 rounded-lg">
        <div className="text-xs font-semibold text-blue-700 mb-1">BSIT Curriculum:</div>
        <div className="text-sm font-semibold text-gray-900">
          <span>{match.curriculum_subject?.code}</span>
          <span className="ml-2 font-normal text-gray-800">{match.curriculum_subject?.title}</span>
          <span className="ml-1.5 text-xs text-gray-600 font-normal">({match.curriculum_subject?.units}u)</span>
        </div>
      </div>

      <div className="p-3 bg-purple-50/80 border border-purple-200 rounded-lg">
        <div className="text-xs font-semibold text-purple-800 mb-1">Applicant's Work Experience:</div>
        <div className="text-xs font-semibold text-purple-950">
          <span>{match.work_experience?.job_title}</span>
          {match.work_experience?.company_name && (
            <span className="ml-2 font-normal text-purple-800">at {match.work_experience.company_name}</span>
          )}
          <span className="ml-2 font-normal text-purple-700">({match.work_experience?.years} yrs)</span>
        </div>
      </div>

      <div className="text-xs text-gray-700 bg-gray-50 border border-gray-200 rounded p-2">
        <span className="font-semibold">Why matched:</span>{' '}
        {match.matching_reason || `Matched based on relevant industry skills overlap (${match.confidence.toFixed(0)}% confidence).`}
      </div>
    </div>
  );
};

/* --- CURRICULUM BROWSER MODAL FOR MATCHING & EDITING --- */
const CurriculumMatchModal = ({
  open,
  onClose,
  subject,            // when matching an unmatched TOR subject
  match,              // when editing / changing an existing match
  workExperience,     // when crediting from work experience
  availableCurriculum = [],
  applicationId,
  onMatched,
}) => {
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedYear, setSelectedYear] = useState('all');
  const [submittingId, setSubmittingId] = useState(null);

  // Determine target evidence
  const torSubj = subject || match?.tor_subject;
  const workExp = workExperience || match?.work_experience;
  const isWork = !!workExp && !torSubj;
  const applicantUnits = torSubj ? Number(torSubj.units || 0) : 999;

  if (!open || (!torSubj && !workExp)) return null;

  // Filter curriculum subjects by search query and selected year
  const filteredCurriculum = availableCurriculum.filter((c) => {
    const query = (searchQuery || '').toLowerCase().trim();
    const matchesQuery =
      !query ||
      (c.code || '').toLowerCase().includes(query) ||
      (c.title || '').toLowerCase().includes(query);

    const matchesYear =
      selectedYear === 'all' || String(c.year) === String(selectedYear);

    return matchesQuery && matchesYear;
  });

  const groupedCurriculum = groupCurriculumByYearAndSem(filteredCurriculum);

  const handleMatchAndApprove = async (curriculumSubject) => {
    const reqUnits = Number(curriculumSubject.units || 0);

    // Rule 1: TOR subject units cannot be less than curriculum units
    if (!isWork && applicantUnits < reqUnits) {
      toast.error(
        `Cannot match: Applicant course "${torSubj.code}" has ${applicantUnits} unit(s), but BSIT course "${curriculumSubject.code}" requires ${reqUnits} unit(s).`
      );
      return;
    }

    setSubmittingId(curriculumSubject.id);
    try {
      if (match?.id) {
        // Overriding / reassigning an existing match
        await subjectMatchApi.override(match.id, {
          curriculum_subject_id: curriculumSubject.id,
          note: isWork
            ? 'Reassigned by evaluator to BSIT curriculum from work experience'
            : 'Reassigned by evaluator to BSIT curriculum from transcript subject',
          status: 'approved',
        });
        toast.success(
          `Match updated: "${curriculumSubject.code}" (${curriculumSubject.title}) is now credited.`
        );
      } else if (isWork && workExp?.id && applicationId) {
        // Creating a new match from work experience
        await subjectMatchApi.create({
          application_id: applicationId,
          curriculum_subject_id: curriculumSubject.id,
          work_experience_id: workExp.id,
          note: `Credited by evaluator from work experience (${workExp.job_title})`,
        });
        toast.success(
          `"${curriculumSubject.code}" (${curriculumSubject.title}) credited from "${workExp.job_title}"`
        );
      } else if (torSubj?.id && applicationId) {
        // Creating a new match for an unmatched TOR subject
        await subjectMatchApi.create({
          application_id: applicationId,
          curriculum_subject_id: curriculumSubject.id,
          tor_subject_id: torSubj.id,
          note: 'Manually matched and approved by evaluator',
        });
        toast.success(
          `"${torSubj.code}" matched and approved with "${curriculumSubject.code}" (${curriculumSubject.title})`
        );
      }
      onClose();
      if (onMatched) onMatched();
    } catch (e) {
      toast.error(
        'Failed to save match: ' + (e.response?.data?.error || e.message)
      );
    } finally {
      setSubmittingId(null);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(isOpen) => !isOpen && onClose()}>
      <DialogContent className="max-w-3xl max-h-[90vh] flex flex-col p-0 overflow-hidden" data-testid="curriculum-match-modal">
        {/* Header */}
        <div className="p-5 bg-gray-50 border-b border-gray-200">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-gray-900 text-lg font-serif">
              <BookOpen className="w-5 h-5 text-maroon" />
              {match ? 'Change / Reassign BSIT Curriculum Match' : isWork ? 'Credit BSIT Curriculum from Work Experience' : 'Match BSIT Curriculum Subject'}
            </DialogTitle>
          </DialogHeader>

          {/* Applicant Target Evidence Card */}
          {torSubj ? (
            <div className="mt-3 p-3 bg-amber-50 border border-amber-200 rounded-lg text-xs">
              <div className="font-semibold text-amber-900 mb-1">Target Applicant Scanned Transcript Subject:</div>
              <div className="flex items-center justify-between gap-2 flex-wrap text-amber-950">
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="font-mono font-bold text-sm text-amber-950">{torSubj.code}</span>
                  <span className="font-medium text-gray-900 text-sm">{torSubj.title}</span>
                </div>
                <div className="flex items-center gap-2 text-xs">
                  <Badge variant="outline" className="border-amber-300 bg-amber-100 text-amber-900 font-semibold">
                    {applicantUnits} {applicantUnits === 1 ? 'Unit' : 'Units'}
                  </Badge>
                  {torSubj.grade && (
                    <Badge variant="outline" className="border-amber-300 bg-amber-100 text-amber-900 font-semibold">
                      Grade: {torSubj.grade}
                    </Badge>
                  )}
                  {torSubj.school_year && (
                    <span className="text-gray-500">AY: {torSubj.school_year}</span>
                  )}
                </div>
              </div>
            </div>
          ) : workExp ? (
            <div className="mt-3 p-3 bg-purple-50 border border-purple-200 rounded-lg text-xs">
              <div className="font-semibold text-purple-900 mb-1">Target Applicant Work Experience Evidence:</div>
              <div className="flex items-center justify-between gap-2 flex-wrap text-purple-950">
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="font-bold text-sm text-purple-950">{workExp.job_title}</span>
                  <span className="font-medium text-purple-800 text-xs">at {workExp.company_name}</span>
                </div>
                <div className="flex items-center gap-2 text-xs">
                  <Badge variant="outline" className="border-purple-300 bg-purple-100 text-purple-900 font-semibold">
                    {workExp.years || 0} Years Experience
                  </Badge>
                  <span className="text-purple-700 font-medium">Unlimited Crediting</span>
                </div>
              </div>
            </div>
          ) : null}

          {/* Search and Year Filter Bar */}
          <div className="mt-4 flex items-center justify-between gap-3 flex-wrap sm:flex-nowrap">
            <div className="relative flex-1 min-w-[220px]">
              <Search className="w-4 h-4 text-gray-400 absolute left-3 top-1/2 -translate-y-1/2" />
              <Input
                placeholder="Search BSIT course code or title..."
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                className="pl-9 text-xs h-8 bg-white"
                autoFocus
              />
            </div>

            {/* Year Filter Tabs */}
            <div className="flex items-center gap-1 bg-gray-200/70 p-0.5 rounded-md flex-shrink-0">
              {[
                { id: 'all', label: 'All Years' },
                { id: '1', label: '1st Year' },
                { id: '2', label: '2nd Year' },
                { id: '3', label: '3rd Year' },
                { id: '4', label: '4th Year' },
              ].map((pill) => (
                <button
                  key={pill.id}
                  type="button"
                  onClick={() => setSelectedYear(pill.id)}
                  className={`text-xs px-2.5 py-1 rounded transition-colors font-medium ${
                    selectedYear === pill.id
                      ? 'bg-maroon text-white shadow-xs'
                      : 'text-gray-600 hover:text-gray-900 hover:bg-gray-100'
                  }`}
                >
                  {pill.label}
                </button>
              ))}
            </div>
          </div>
        </div>

        {/* Scrollable Curriculum List Grouped by Year and Semester */}
        <div className="flex-1 overflow-y-auto p-5 space-y-6 max-h-[55vh]">
          {groupedCurriculum.length === 0 ? (
            <div className="text-center py-12 text-gray-500 text-sm">
              No matching BSIT curriculum subjects found for "{searchQuery}".
            </div>
          ) : (
            groupedCurriculum.map((group) => (
              <div key={group.key} className="space-y-2">
                {/* Year & Semester Section Header */}
                <div className="flex items-center justify-between pb-1.5 border-b border-gray-200">
                  <div className="flex items-center gap-2">
                    <div className="w-2 h-2 rounded-full bg-maroon" />
                    <h4 className="font-serif font-bold text-sm text-gray-900">
                      {group.title}
                    </h4>
                  </div>
                  <span className="text-xs text-gray-500 font-medium">
                    {group.subjects.length} {group.subjects.length === 1 ? 'Subject' : 'Subjects'}
                  </span>
                </div>

                {/* Subject Cards Grid / List */}
                <div className="grid gap-2">
                  {group.subjects.map((curSubj) => {
                    const reqUnits = Number(curSubj.units || 0);
                    const isEligible = isWork || applicantUnits >= reqUnits;
                    const isSubmitting = submittingId === curSubj.id;
                    const isCurrentMatch = match?.curriculum_subject?.id === curSubj.id;

                    return (
                      <div
                        key={curSubj.id}
                        className={`p-3 rounded-lg border transition-all flex items-center justify-between gap-4 flex-wrap sm:flex-nowrap ${
                          isCurrentMatch
                            ? 'border-blue-400 bg-blue-50/70 shadow-xs ring-1 ring-blue-300'
                            : isEligible
                            ? 'border-gray-200 bg-white hover:border-maroon/40 hover:shadow-2xs'
                            : 'border-gray-200 bg-gray-50/60 opacity-80'
                        }`}
                      >
                        {/* Course Info */}
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-2 flex-wrap">
                            <span className="font-mono font-bold text-maroon text-sm">
                              {curSubj.code}
                            </span>
                            <span className="font-semibold text-gray-900 text-xs">
                              {curSubj.title}
                            </span>
                            <Badge variant="outline" className="text-[11px] bg-gray-50 text-gray-700 border-gray-200 font-medium">
                              {reqUnits} Units
                            </Badge>
                            {isCurrentMatch && (
                              <Badge className="bg-blue-100 text-blue-800 border-blue-300 text-[10px] font-semibold">
                                Currently Assigned
                              </Badge>
                            )}
                          </div>
                          {curSubj.description && (
                            <p className="text-[11px] text-gray-500 mt-0.5 line-clamp-1">
                              {curSubj.description}
                            </p>
                          )}
                        </div>

                        {/* Eligibility Status & Action Button */}
                        <div className="flex items-center gap-2.5 flex-shrink-0">
                          {isWork ? (
                            <Badge className="bg-purple-50 text-purple-700 border border-purple-200 text-xs font-medium">
                              Eligible (Work Experience)
                            </Badge>
                          ) : isEligible ? (
                            <Badge className="bg-emerald-50 text-emerald-700 border border-emerald-200 text-xs font-medium">
                              Eligible ({applicantUnits}u &ge; {reqUnits}u)
                            </Badge>
                          ) : (
                            <Badge className="bg-amber-50 text-amber-700 border border-amber-200 text-xs font-medium">
                              Needs {reqUnits}u (Applicant: {applicantUnits}u)
                            </Badge>
                          )}

                          <Button
                            size="sm"
                            disabled={!isEligible || !!submittingId || isCurrentMatch}
                            onClick={() => handleMatchAndApprove(curSubj)}
                            className={
                              isCurrentMatch
                                ? 'bg-blue-600 text-white text-xs h-7 px-3 cursor-default opacity-80'
                                : isEligible
                                ? 'bg-emerald-600 hover:bg-emerald-700 text-white text-xs h-7 px-3 flex items-center gap-1 font-medium shadow-2xs'
                                : 'bg-gray-200 text-gray-500 text-xs h-7 px-3 cursor-not-allowed'
                            }
                          >
                            {isSubmitting ? (
                              <Loader2 className="w-3.5 h-3.5 animate-spin" />
                            ) : isCurrentMatch ? (
                              <CheckCircle2 className="w-3.5 h-3.5" />
                            ) : (
                              <CheckCircle2 className="w-3.5 h-3.5" />
                            )}
                            {isCurrentMatch ? 'Current' : match ? 'Select & Approve' : 'Match & Approve'}
                          </Button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            ))
          )}
        </div>

        {/* Modal Footer */}
        <div className="p-3.5 bg-gray-50 border-t border-gray-200 flex items-center justify-between">
          <span className="text-xs text-gray-500 font-medium">
            {availableCurriculum.length} BSIT curriculum subjects available in total
          </span>
          <Button variant="outline" size="sm" onClick={onClose} className="text-xs">
            Cancel
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
};

/* --- UNMATCHED APPLICANT SUBJECTS TABLE --- */
const UnmatchedApplicantSubjectsTable = ({
  unmatchedSubjects = [],
  onBrowseSubject,
  onDisregard,
  canReview,
  isFinalized,
  onPreviewTor,
  documents = [],
}) => {
  const torDoc = (documents || []).find((d) => d.document_type === 'tor') || (documents || [])[0];
  const totalUnits = unmatchedSubjects.reduce((sum, s) => sum + Number(s.units || 0), 0);

  return (
    <Card className="p-5 border-amber-200 bg-amber-50/40 shadow-2xs">
      <div className="flex items-center justify-between mb-1.5 flex-wrap gap-2">
        <h3 className="font-serif font-semibold text-amber-950 text-base flex items-center gap-2">
          <FileText className="w-4 h-4 text-amber-700" />
          Unmatched Applicant Scanned Subjects ({unmatchedSubjects.length})
        </h3>
        <span className="text-xs text-amber-900 bg-amber-100/90 border border-amber-200 px-2.5 py-0.5 rounded-full font-semibold">
          {totalUnits} Units to Review
        </span>
      </div>
      <p className="text-xs text-amber-800 mb-4">
        These applicant transcript subjects have no BSIT curriculum match yet. Click <strong>Browse &amp; Match</strong> to browse courses by year and semester and credit them.
        {onDisregard && <span className="ml-1">Click <strong>Disregard</strong> to reject subjects that are not applicable to any BSIT subject.</span>}
      </p>

      <div className="overflow-x-auto border border-amber-200 rounded-lg bg-white shadow-2xs">
        <table className="w-full text-left text-xs border-collapse">
          <thead className="bg-amber-100/80 border-b border-amber-200 text-amber-950 font-semibold uppercase tracking-wider text-[11px]">
            <tr>
              <th className="py-2.5 px-3 w-10 text-center">#</th>
              <th className="py-2.5 px-3 min-w-[240px]">Applicant Scanned Subject</th>
              <th className="py-2.5 px-3 text-right pr-4">{onDisregard ? 'Actions' : 'Curriculum Action'}</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-amber-100">
            {unmatchedSubjects.map((subj, idx) => {
              const applicantUnits = Number(subj.units || 0);

              return (
                <tr key={subj.id} className="hover:bg-amber-50/40 transition-colors">
                  <td className="py-3 px-3 text-center text-xs text-amber-800/70 font-medium align-middle">
                    {idx + 1}
                  </td>
                  <td className="py-3 px-3 align-middle">
                    <div className="flex items-baseline gap-1.5 flex-wrap">
                      <span className="font-mono font-bold text-amber-950 text-xs">{subj.code}</span>
                      <span className="font-semibold text-gray-900">{subj.title}</span>
                    </div>
                    <div className="mt-1 flex items-center gap-2 flex-wrap text-[11px]">
                      <span className="bg-amber-100/90 text-amber-900 border border-amber-200 px-1.5 py-0.5 rounded font-medium">
                        {applicantUnits} Units
                      </span>
                      {subj.grade && (
                        <span className="text-gray-600 bg-gray-100 border border-gray-200 px-1.5 py-0.5 rounded font-medium">
                          Grade: {subj.grade}
                        </span>
                      )}
                      {subj.term_label && (
                        <span className="text-gray-500 italic">
                          {subj.term_label}
                        </span>
                      )}
                      {torDoc && onPreviewTor && (
                        <button
                          type="button"
                          onClick={() =>
                            onPreviewTor(torDoc, {
                              code: subj.code,
                              title: subj.title,
                              grade: subj.grade,
                              units: subj.units,
                            })
                          }
                          className="text-maroon hover:underline inline-flex items-center gap-1 font-medium ml-1"
                        >
                          <Eye className="w-3 h-3" />
                          Proof
                        </button>
                      )}
                    </div>
                  </td>
                  <td className="py-3 px-3 align-middle text-right pr-4">
                    {!isFinalized && canReview && (
                      <div className="flex items-center justify-end gap-2 flex-wrap">
                        <Button
                          size="sm"
                          className="bg-maroon hover:bg-maroon-dark text-white h-7 text-xs px-3 font-medium inline-flex items-center gap-1.5 shadow-2xs transition-colors"
                          onClick={() => onBrowseSubject(subj)}
                          title="Browse BSIT curriculum courses to match and credit"
                        >
                          <BookOpen className="w-3.5 h-3.5" />
                          Browse &amp; Match
                        </Button>
                        {onDisregard && (
                          <Button
                            size="sm"
                            variant="outline"
                            className="h-7 text-xs px-3 font-medium inline-flex items-center gap-1.5 border-red-300 text-red-700 hover:bg-red-50 hover:border-red-400 transition-colors"
                            onClick={() => onDisregard(subj)}
                            title="Disregard this subject — not applicable to any BSIT curriculum"
                          >
                            <XCircle className="w-3 h-3" />
                            Disregard
                          </Button>
                        )}
                      </div>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </Card>
  );
};

export default EvaluatorReviewPage;
