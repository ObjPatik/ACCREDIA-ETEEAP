export const CERTIFICATE_RUBRIC_PREVIEW = {
  weights: {
    issuer_tier: 30,
    contact_hours: 25,
    assessment_rigor: 30,
    recency: 15,
  },
  contactHoursBenchmark: 54,
  criteria: [
    {
      field: 'issuer_tier',
      label: 'Issuer accreditation tier',
      description: 'Review issuer recognition and registry verification.',
    },
    {
      field: 'contact_hours',
      label: 'Contact hours',
      description: 'Review verified learning hours against the configured benchmark.',
    },
    {
      field: 'assessment_rigor',
      label: 'Assessment rigor',
      description: 'Review the certificate evidence of assessment and practical work.',
    },
    {
      field: 'recency',
      label: 'Certificate recency',
      description: 'Consider how recently the certificate was issued.',
    },
  ],
};
