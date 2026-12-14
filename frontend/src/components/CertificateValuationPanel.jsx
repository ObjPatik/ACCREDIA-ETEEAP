import React, { useEffect, useState } from 'react';
import { Award, Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from './ui/button';
import { Input } from './ui/input';
import { Textarea } from './ui/textarea';
import { documentApi, subjectMatchApi } from '../lib/api';
import {
  assessmentLevels,
  initialCertificateValuationForm,
  issuerTiers,
} from './certificateValuationForm';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from './ui/dialog';

export const CertificateValuationPanel = ({
  document,
  applicationId,
  curriculum,
  matches,
  onUpdated,
  onCredited,
}) => {
  const valuation = document.certificate_valuation;
  const [dialogOpen, setDialogOpen] = useState(false);
  const [extractedMetadata, setExtractedMetadata] = useState(document.certificate_metadata || {});
  const [form, setForm] = useState(() => initialCertificateValuationForm(
    valuation,
    document.certificate_metadata,
  ));
  const [touchedFields, setTouchedFields] = useState({});
  const [extractionError, setExtractionError] = useState('');
  const [reprocessing, setReprocessing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [selectedCourseId, setSelectedCourseId] = useState('');
  const [crediting, setCrediting] = useState(false);
  const [matching, setMatching] = useState(false);
  const [excludedCredits, setExcludedCredits] = useState([]);

  useEffect(() => {
    setExtractedMetadata(document.certificate_metadata || {});
  }, [document.id, document.certificate_metadata]);

  useEffect(() => {
    const suggestedForm = initialCertificateValuationForm(valuation, extractedMetadata);
    setForm((current) => Object.keys(suggestedForm).reduce((next, field) => ({
      ...next,
      [field]: touchedFields[field] ? current[field] : suggestedForm[field],
    }), {}));
  }, [document.id, valuation, extractedMetadata, touchedFields]);

  useEffect(() => {
    if (!['pending', 'processing'].includes(document.ocr_status)) return undefined;

    let active = true;
    let timer;
    const pollExtractionStatus = async () => {
      try {
        const response = await documentApi.status(document.id);
        if (!active) return;

        const statusData = response.data;
        const metadata = statusData.certificate_metadata || {};
        setExtractionError('');
        setExtractedMetadata((current) => (
          JSON.stringify(current) === JSON.stringify(metadata) ? current : metadata
        ));

        const changedFields = [
          'ocr_status',
          'certificate_metadata',
          'scan_dpi',
          'legibility_warning',
          'ocr_error',
          'certificate_verification_status',
          'certificate_issuer_accredited',
          'certificate_verified_issuer',
          'certificate_verification_message',
        ];
        const changed = changedFields.some((field) => (
          field === 'certificate_metadata'
            ? JSON.stringify(metadata) !== JSON.stringify(document.certificate_metadata || {})
            : statusData[field] !== document[field]
        ));
        if (changed) onUpdated({ ...document, ...statusData });

        if (['pending', 'processing'].includes(statusData.ocr_status)) {
          timer = window.setTimeout(pollExtractionStatus, 2000);
        }
      } catch (error) {
        if (active) {
          setExtractionError(
            error.response?.data?.error || 'Unable to refresh certificate extraction status.'
          );
        }
      }
    };

    timer = window.setTimeout(pollExtractionStatus, 1000);
    return () => {
      active = false;
      if (timer) window.clearTimeout(timer);
    };
  }, [document, onUpdated]);

  const certificateCredit = matches.find((match) => (
    match.certificate_valuation?.id === valuation?.id
    && ['approved', 'overridden'].includes(match.status)
  ));
  const alreadyCreditedCourseIds = new Set(
    matches
      .filter((match) => ['approved', 'overridden'].includes(match.status))
      .map((match) => match.curriculum_subject?.id || match.curriculum_subject_id)
      .filter(Boolean)
  );
  const availableCourses = curriculum.filter((course) => !alreadyCreditedCourseIds.has(course.id));
  const recommendations = valuation?.subject_recommendations || [];

  const update = (key, value) => {
    setTouchedFields((current) => ({ ...current, [key]: true }));
    setForm((current) => ({ ...current, [key]: value }));
  };

  const submit = async (event) => {
    event.preventDefault();
    setSaving(true);
    try {
      const response = await documentApi.valueCertificate(document.id, {
        ...form,
        confirm_verified: true,
      });
      onUpdated(response.data);
      toast.success('Certificate metadata verified and valued');
    } catch (error) {
      const message = error.response?.data?.error
        || Object.values(error.response?.data || {}).flat().join(' ')
        || 'Unable to value certificate';
      toast.error(message);
    } finally {
      setSaving(false);
    }
  };

  const creditCertificate = async (courseId = selectedCourseId) => {
    if (!courseId) return;
    setCrediting(true);
    try {
      await subjectMatchApi.create({
        application_id: applicationId,
        curriculum_subject_id: courseId,
        certificate_valuation_id: valuation.id,
        note: `Credited from verified certificate "${valuation.certificate_title}" (${valuation.contact_hours} contact hours)`,
      });
      setSelectedCourseId('');
      onCredited();
      toast.success('Certificate credited to BSIT course');
    } catch (error) {
      const message = error.response?.data?.error
        || error.response?.data?.detail
        || error.message
        || 'Unable to credit certificate to course';
      toast.error(message);
    } finally {
      setCrediting(false);
    }
  };

  const matchCertificate = async () => {
    setMatching(true);
    try {
      const response = await documentApi.matchCertificate(document.id);
      setExcludedCredits(response.data.excluded_credited_subjects || []);
      onUpdated(response.data);
      toast.success(`Generated ${response.data.certificate_valuation?.subject_recommendations?.length || 0} syllabus candidates`);
    } catch (error) {
      const message = error.response?.data?.error || 'Unable to match certificate competencies';
      toast.error(message);
    } finally {
      setMatching(false);
    }
  };

  const retryCertificateExtraction = async () => {
    setReprocessing(true);
    setExtractionError('');
    try {
      const response = await documentApi.reprocess(document.id);
      const updatedDocument = response.data;
      setExtractedMetadata(updatedDocument.certificate_metadata || {});
      onUpdated(updatedDocument);
      if (updatedDocument.ocr_status === 'completed') {
        toast.success('Certificate extraction completed');
      } else {
        toast.error(updatedDocument.ocr_error || 'Certificate extraction did not detect any fields.');
      }
    } catch (error) {
      const message = error.response?.data?.error || 'Unable to retry certificate extraction';
      setExtractionError(message);
      toast.error(message);
    } finally {
      setReprocessing(false);
    }
  };

  const hasExtractedMetadata = Object.values(extractedMetadata).some((value) => (
    Array.isArray(value) ? value.length > 0 : Boolean(value)
  ));
  const recommendationClass = (recommendation) => {
    if (recommendation === 'full_credit') return 'border-green-200 bg-green-50 text-green-800';
    if (recommendation === 'partial_credit') return 'border-yellow-200 bg-yellow-50 text-yellow-800';
    if (recommendation === 'review_only') return 'border-orange-200 bg-orange-50 text-orange-800';
    return 'border-blue-200 bg-blue-50 text-blue-800';
  };

  return (
    <>
      <Button
        type="button"
        size="sm"
        variant="outline"
        className="mt-2 w-full justify-between border-amber-300 text-amber-950 hover:bg-amber-50"
        onClick={() => setDialogOpen(true)}
        data-testid={`open-certificate-valuation-${document.id}`}
      >
        <span className="flex items-center gap-1.5">
          <Award className="h-3.5 w-3.5" />
          {valuation ? 'Review certificate valuation' : 'Value certificate'}
        </span>
        {valuation && (
          <span className="text-maroon">{Number(valuation.total_score).toFixed(2)} / 100</span>
        )}
      </Button>
      <Dialog open={dialogOpen} onOpenChange={setDialogOpen}>
        <DialogContent
          className="max-h-[90vh] w-[calc(100vw-2rem)] max-w-5xl overflow-x-hidden overflow-y-auto"
          data-testid={`certificate-valuation-modal-${document.id}`}
        >
          <DialogHeader>
            <DialogTitle>Certificate valuation</DialogTitle>
            <DialogDescription>
              Review {document.file_name} and verify the certificate details before calculating its value.
            </DialogDescription>
          </DialogHeader>
          <div className="rounded-md border border-amber-200 bg-amber-50/60 p-3" data-testid={`certificate-valuation-${document.id}`}>
      <div className="flex items-center justify-between gap-2 text-xs font-semibold text-amber-950">
        <span>Certificate assessment</span>
        {valuation && (
          <span className="text-sm text-maroon">{Number(valuation.total_score).toFixed(2)} / 100</span>
        )}
      </div>
      <p className="text-[11px] text-gray-600 mt-1">
        AI-extracted values are prefilled when available. Verify them against the original; issuer tier, assessment rigor, and verification notes require reviewer judgment.
        Contact hours are benchmarked against 54 hours.
      </p>
      {['pending', 'processing'].includes(document.ocr_status) && (
        <p role="status" className="mt-2 text-[11px] text-amber-800">
          <Loader2 className="mr-1 inline h-3 w-3 animate-spin" />
          Extracting certificate metadata. Detected values will appear here when ready.
        </p>
      )}
      {document.ocr_status === 'failed' && document.ocr_error && (
        <p role="alert" className="mt-2 text-[11px] text-red-700">
          Extraction failed: {document.ocr_error} You can enter the values manually.
        </p>
      )}
      {(document.ocr_status === 'failed'
        || (document.ocr_status === 'completed' && !hasExtractedMetadata)) && (
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="mt-2"
          onClick={retryCertificateExtraction}
          disabled={reprocessing}
        >
          {reprocessing && <Loader2 className="mr-1 h-3 w-3 animate-spin" />}
          {reprocessing ? 'Retrying extraction...' : 'Retry certificate extraction'}
        </Button>
      )}
      {extractionError && (
        <p role="alert" className="mt-2 text-[11px] text-red-700">{extractionError}</p>
      )}

      {valuation?.criterion_breakdown && (
        <div className="my-2 space-y-1">
          {Object.entries(valuation.criterion_breakdown).map(([key, item]) => (
            <div key={key} className="flex justify-between gap-2 text-[10px] text-gray-700">
              <span>{key.replace(/_/g, ' ')} ({item.weight}%)</span>
              <span>{item.score}/100 · {item.weighted_points} pts</span>
            </div>
          ))}
          <p className="text-[10px] text-gray-500">Rubric version {valuation.rubric_version}</p>
        </div>
      )}

      <form className="mt-2 space-y-2" onSubmit={submit}>
        <Input
          aria-label="Certificate title"
          placeholder="Certificate title"
          value={form.certificate_title}
          onChange={(event) => update('certificate_title', event.target.value)}
          required
        />
        <Textarea
          aria-label="Certificate competency descriptors"
          placeholder="List the certificate's verified competencies or learning outcomes"
          value={form.competency_descriptors}
          onChange={(event) => update('competency_descriptors', event.target.value)}
          rows={3}
          required
        />
        <Input
          aria-label="Issuer name"
          placeholder="Issuing organization"
          value={form.issuer_name}
          onChange={(event) => update('issuer_name', event.target.value)}
          required
        />
        <div className="grid grid-cols-2 gap-2">
          <select
            aria-label="Issuer tier"
            className="h-9 min-w-0 rounded-md border border-input bg-white px-2 text-xs"
            value={form.issuer_tier}
            onChange={(event) => update('issuer_tier', event.target.value)}
            required
          >
            <option value="">Issuer tier</option>
            {issuerTiers.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
          <Input
            aria-label="Issue date"
            type="date"
            value={form.issue_date}
            onChange={(event) => update('issue_date', event.target.value)}
            required
          />
          <Input
            aria-label="Contact hours"
            type="number"
            min="0"
            step="0.01"
            placeholder="Contact hours"
            value={form.contact_hours}
            onChange={(event) => update('contact_hours', event.target.value)}
            required
          />
          <select
            aria-label="Assessment rigor"
            className="h-9 min-w-0 rounded-md border border-input bg-white px-2 text-xs"
            value={form.assessment_rigor}
            onChange={(event) => update('assessment_rigor', event.target.value)}
            required
          >
            <option value="">Assessment rigor</option>
            {assessmentLevels.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
        </div>
        <Textarea
          aria-label="Verification note"
          placeholder="Record how issuer, hours, date, and assessment were verified"
          value={form.verification_note}
          onChange={(event) => update('verification_note', event.target.value)}
          rows={2}
          required
        />
        <label className="flex items-start gap-2 text-[11px] text-gray-700">
          <input
            type="checkbox"
            checked={form.confirm_verified}
            onChange={(event) => update('confirm_verified', event.target.checked)}
            required
          />
          I checked these values against the certificate document.
        </label>
        <Button type="submit" size="sm" disabled={saving} className="w-full bg-maroon text-white hover:bg-maroon-dark">
          {saving && <Loader2 className="mr-2 h-3.5 w-3.5 animate-spin" />}
          {valuation ? 'Recalculate valuation' : 'Verify and calculate CVS'}
        </Button>
      </form>

      {valuation && (
        <p className="mt-2 text-[10px] text-gray-500">
          Verified by {valuation.verified_by_name} on {new Date(valuation.verified_at).toLocaleDateString()}.
        </p>
      )}
      {valuation && (
        <div className="mt-3 border-t border-amber-200 pt-3">
          <div className="flex items-center justify-between gap-2">
            <div className="text-xs font-semibold text-gray-800">BSIT competency matches</div>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={matching || (valuation.competency_descriptors || '').trim().length < 12}
              onClick={matchCertificate}
              className="h-7 border-maroon/30 px-2 text-[11px] text-maroon"
            >
              {matching && <Loader2 className="mr-1 h-3 w-3 animate-spin" />}
              {recommendations.length ? 'Re-run matcher' : 'Find Top-3 matches'}
            </Button>
          </div>
          <p className="mt-1 text-[10px] text-gray-500">
            Sentence-BERT cosine similarity against the stored CIT-U course descriptions. Scores are similarity indicators, not calibrated probabilities or automatic credit decisions.
          </p>
          {(valuation.competency_descriptors || '').trim().length < 12 && (
            <p className="mt-1 text-[10px] text-amber-800">
              Verify competency descriptors before running the matcher.
            </p>
          )}
          {valuation.recommendation_model && (
            <p className="mt-1 text-[10px] text-gray-500">
              Model: {valuation.recommendation_model}
              {valuation.recommendations_generated_at
                ? ` · ${new Date(valuation.recommendations_generated_at).toLocaleString()}`
                : ''}
            </p>
          )}
          {recommendations.length ? (
            <div className="mt-2 space-y-2">
              {recommendations.map((recommendation) => (
                <div
                  key={recommendation.curriculum_subject_id}
                  className="rounded border border-gray-200 bg-white p-2"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="text-xs font-semibold text-gray-900">
                      {recommendation.rank}. {recommendation.curriculum_code} — {recommendation.curriculum_title}
                    </div>
                    <span className={`shrink-0 rounded border px-1.5 py-0.5 text-[10px] font-medium ${recommendationClass(recommendation.recommendation_class)}`}>
                      {recommendation.recommendation_label}
                    </span>
                  </div>
                  <div className="mt-1 flex items-center justify-between gap-2 text-[10px] text-gray-600">
                    <span>Cosine similarity {(Number(recommendation.cosine_similarity) * 100).toFixed(1)}%</span>
                    {['full_credit', 'partial_credit'].includes(recommendation.recommendation_class)
                      && Number(valuation.contact_hours) >= 54
                      && !alreadyCreditedCourseIds.has(recommendation.curriculum_subject_id) && (
                        <Button
                          type="button"
                          size="sm"
                          disabled={crediting}
                          onClick={() => creditCertificate(recommendation.curriculum_subject_id)}
                          className="h-6 px-2 text-[10px] bg-maroon text-white hover:bg-maroon-dark"
                        >
                          Credit course
                        </Button>
                      )}
                  </div>
                  {recommendation.below_threshold && (
                    <p className="mt-1 text-[10px] text-orange-800">
                      Below the similarity cutoff. Review manually; this is not a credit recommendation.
                    </p>
                  )}
                </div>
              ))}
            </div>
          ) : (
            <p className="mt-2 text-[11px] text-gray-500">
              {valuation.recommendations_generated_at
                ? 'No uncredited candidates are available. Check the program curriculum and existing credits.'
                : 'No candidates generated yet. Run the matcher after verifying the competencies.'}
            </p>
          )}
          {excludedCredits.length > 0 && (
            <p className="mt-2 text-[10px] text-amber-800">
              Excluded already-credited courses: {excludedCredits.map((course) => `${course.curriculum_code} (${course.credited_from})`).join(', ')}.
            </p>
          )}
        </div>
      )}
      {valuation && Number(valuation.contact_hours) < 54 && (
        <p className="mt-2 text-[11px] font-medium text-amber-800">
          Not eligible for course credit: at least 54 verified contact hours are required.
        </p>
      )}
      {valuation && Number(valuation.contact_hours) >= 54 && certificateCredit && (
        <p className="mt-2 text-[11px] font-medium text-green-800">
          Credited to {certificateCredit.curriculum_subject?.code} — {certificateCredit.curriculum_subject?.title}
        </p>
      )}
      {valuation && Number(valuation.contact_hours) >= 54 && !certificateCredit && (
        <div className="mt-3 flex gap-2">
          <select
            aria-label="Course to credit from certificate"
            className="h-9 min-w-0 flex-1 rounded-md border border-input bg-white px-2 text-xs"
            value={selectedCourseId}
            onChange={(event) => setSelectedCourseId(event.target.value)}
          >
            <option value="">Select an uncredited BSIT course</option>
            {availableCourses.map((course) => (
              <option key={course.id} value={course.id}>{course.code} — {course.title}</option>
            ))}
          </select>
          <Button
            type="button"
            size="sm"
            disabled={!selectedCourseId || crediting || availableCourses.length === 0}
            onClick={() => creditCertificate(selectedCourseId)}
            className="bg-maroon text-white hover:bg-maroon-dark"
          >
            {crediting ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : 'Credit'}
          </Button>
        </div>
      )}
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
};
