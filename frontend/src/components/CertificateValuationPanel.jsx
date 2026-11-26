import React, { useEffect, useState } from 'react';
import { Award, Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from './ui/button';
import { Input } from './ui/input';
import { Textarea } from './ui/textarea';
import { documentApi, subjectMatchApi } from '../lib/api';

const issuerTiers = [
  ['government_accredited', 'Government-accredited issuer'],
  ['recognized_hei', 'Recognized higher education institution'],
  ['professional_body', 'Professional body'],
  ['other_verified', 'Other verified issuer'],
];

const assessmentLevels = [
  ['none', 'No assessment'],
  ['attendance', 'Attendance/completion only'],
  ['quiz', 'Quiz or knowledge check'],
  ['written_exam', 'Written examination'],
  ['practical', 'Practical assessment'],
  ['exam_and_practical', 'Written and practical assessment'],
];

const initialForm = (valuation) => ({
  certificate_title: valuation?.certificate_title || '',
  competency_descriptors: valuation?.competency_descriptors || '',
  issuer_name: valuation?.issuer_name || '',
  issuer_tier: valuation?.issuer_tier || '',
  issue_date: valuation?.issue_date || '',
  contact_hours: valuation?.contact_hours || '',
  assessment_rigor: valuation?.assessment_rigor || '',
  verification_note: valuation?.verification_note || '',
  confirm_verified: false,
});

export const CertificateValuationPanel = ({
  document,
  applicationId,
  curriculum,
  matches,
  onUpdated,
  onCredited,
}) => {
  const valuation = document.certificate_valuation;
  const [form, setForm] = useState(() => initialForm(valuation));
  const [saving, setSaving] = useState(false);
  const [selectedCourseId, setSelectedCourseId] = useState('');
  const [crediting, setCrediting] = useState(false);
  const [matching, setMatching] = useState(false);
  const [excludedCredits, setExcludedCredits] = useState([]);

  useEffect(() => {
    setForm(initialForm(valuation));
  }, [document.id, valuation]);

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

  const update = (key, value) => setForm((current) => ({ ...current, [key]: value }));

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
      const message = error.response?.data?.error || 'Unable to credit certificate to course';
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
      toast.success(`Generated ${response.data.certificate_valuation?.subject_recommendations?.length || 0} syllabus matches`);
    } catch (error) {
      const message = error.response?.data?.error || 'Unable to match certificate competencies';
      toast.error(message);
    } finally {
      setMatching(false);
    }
  };

  const recommendationClass = (recommendation) => {
    if (recommendation === 'full_credit') return 'border-green-200 bg-green-50 text-green-800';
    if (recommendation === 'partial_credit') return 'border-yellow-200 bg-yellow-50 text-yellow-800';
    return 'border-blue-200 bg-blue-50 text-blue-800';
  };

  return (
    <div className="mt-3 border border-amber-200 rounded-md bg-amber-50/60 p-3" data-testid={`certificate-valuation-${document.id}`}>
      <div className="flex items-center gap-1.5 text-xs font-semibold text-amber-950">
        <Award className="w-3.5 h-3.5" />
        Certificate valuation
        {valuation && (
          <span className="ml-auto text-sm text-maroon">{Number(valuation.total_score).toFixed(2)} / 100</span>
        )}
      </div>
      <p className="text-[11px] text-gray-600 mt-1">
        Review the original document, then confirm the metadata below. Contact hours are benchmarked against 54 hours.
      </p>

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
                    <span>Cosine similarity {Number(recommendation.cosine_similarity).toFixed(3)} · {recommendation.confidence}%</span>
                    {recommendation.recommendation_class !== 'portfolio_support'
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
                </div>
              ))}
            </div>
          ) : (
            <p className="mt-2 text-[11px] text-gray-500">No recommendations yet. Run the matcher after verifying the competencies.</p>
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
            onClick={creditCertificate}
            className="bg-maroon text-white hover:bg-maroon-dark"
          >
            {crediting ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : 'Credit'}
          </Button>
        </div>
      )}
    </div>
  );
};
