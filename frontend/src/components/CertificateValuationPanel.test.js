import { initialCertificateValuationForm } from './certificateValuationForm';

describe('initialCertificateValuationForm', () => {
  it('prefills extracted fields while leaving reviewer confirmations unset', () => {
    const form = initialCertificateValuationForm(null, {
      title: 'First Aid Training',
      issuer: 'Example Institute',
      competencies: ['CPR', 'Emergency response'],
      issue_date: '2026-03-14',
      contact_hours: '8 contact hours',
    });

    expect(form).toMatchObject({
      certificate_title: 'First Aid Training',
      competency_descriptors: 'CPR\nEmergency response',
      issuer_name: 'Example Institute',
      issue_date: '2026-03-14',
      contact_hours: '8',
      issuer_tier: '',
      assessment_rigor: '',
      verification_note: '',
      confirm_verified: false,
    });
  });

  it('does not guess ambiguous hours or numeric date formats', () => {
    const form = initialCertificateValuationForm(null, {
      issue_date: '04/05/2026',
      contact_hours: '8 hours per week for 3 weeks',
    });

    expect(form.issue_date).toBe('');
    expect(form.contact_hours).toBe('');
  });

  it('keeps verified valuation fields ahead of extracted suggestions', () => {
    const form = initialCertificateValuationForm(
      {
        certificate_title: 'Verified title',
        issuer_name: 'Verified issuer',
        contact_hours: 12,
      },
      {
        title: 'Extracted title',
        issuer: 'Extracted issuer',
        contact_hours: '8 hours',
      },
    );

    expect(form.certificate_title).toBe('Verified title');
    expect(form.issuer_name).toBe('Verified issuer');
    expect(form.contact_hours).toBe(12);
  });
});
