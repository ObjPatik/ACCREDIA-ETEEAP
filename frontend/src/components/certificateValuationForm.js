export const issuerTiers = [
  ['government_accredited', 'Government-accredited issuer'],
  ['recognized_hei', 'Recognized higher education institution'],
  ['professional_body', 'Professional body'],
  ['other_verified', 'Other verified issuer'],
];

export const assessmentLevels = [
  ['none', 'No assessment'],
  ['attendance', 'Attendance/completion only'],
  ['quiz', 'Quiz or knowledge check'],
  ['written_exam', 'Written examination'],
  ['practical', 'Practical assessment'],
  ['exam_and_practical', 'Written and practical assessment'],
];

const textValue = (value) => (
  typeof value === 'string' || typeof value === 'number' ? String(value).trim() : ''
);

const normalizeIssueDate = (value) => {
  const dateText = textValue(value);
  const isoDate = dateText.match(/^(\d{4}-\d{2}-\d{2})(?:$|T)/);
  if (isoDate) return isoDate[1];
  if (!/[a-z]/i.test(dateText)) return '';

  const timestamp = Date.parse(dateText);
  return Number.isNaN(timestamp) ? '' : new Date(timestamp).toISOString().slice(0, 10);
};

const normalizeContactHours = (value) => {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  const hours = textValue(value).match(/^\s*(\d+(?:\.\d+)?)\s*(?:(?:contact\s*)?hours?)?\s*$/i);
  return hours?.[1] || '';
};

const choiceValue = (choices, value) => {
  const normalized = textValue(value).toLowerCase();
  return choices.find(([choice, label]) => (
    choice.toLowerCase() === normalized || label.toLowerCase() === normalized
  ))?.[0] || '';
};

export const initialCertificateValuationForm = (valuation, metadata = {}) => {
  const competencies = metadata.competencies ?? metadata.skills ?? metadata.learning_outcomes;
  const competencyDescriptors = Array.isArray(competencies)
    ? competencies.map(textValue).filter(Boolean).join('\n')
    : textValue(competencies);
  const contactHours = valuation?.contact_hours !== undefined && valuation?.contact_hours !== null
    ? valuation.contact_hours
    : normalizeContactHours(metadata.contact_hours ?? metadata.hours ?? metadata.duration);

  return {
    certificate_title: valuation?.certificate_title || textValue(metadata.title ?? metadata.certificate_title),
    competency_descriptors: valuation?.competency_descriptors || competencyDescriptors,
    issuer_name: valuation?.issuer_name || textValue(metadata.issuer ?? metadata.issuing_organization),
    issuer_tier: valuation?.issuer_tier || choiceValue(issuerTiers, metadata.issuer_tier),
    issue_date: valuation?.issue_date || normalizeIssueDate(metadata.issue_date ?? metadata.date_issued),
    contact_hours: contactHours,
    assessment_rigor: valuation?.assessment_rigor || choiceValue(assessmentLevels, metadata.assessment_rigor),
    verification_note: valuation?.verification_note || '',
    confirm_verified: false,
  };
};
