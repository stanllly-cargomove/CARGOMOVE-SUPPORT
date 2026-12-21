import type { RegistrationSubmission, RegistrationType } from '../src/types/index.js';

export type RegistrationEditField = readonly [key: string, label: string, required?: boolean];

export const companyEditSections: { title: string; fields: RegistrationEditField[] }[] = [
  { title: 'Company details', fields: [
    ['name', 'Company name', true], ['short_name', 'Short name'],
    ['registration_number_old', 'Old registration number'], ['registration_number_new', 'New registration number'],
  ] },
  { title: 'Contact', fields: [
    ['contact_name', 'Contact name'], ['contact_designation', 'Contact designation'],
    ['contact_email', 'Contact email'], ['contact_mobile', 'Contact mobile'], ['office_phone', 'Office phone'], ['fax', 'Fax'],
  ] },
  { title: 'Address', fields: [
    ['address1', 'Address line 1'], ['address2', 'Address line 2'], ['block', 'Block'],
    ['city', 'City'], ['state', 'State'], ['postcode', 'Postcode'], ['country', 'Country'],
  ] },
];

export const registrationEditFields: Record<RegistrationType, readonly RegistrationEditField[]> = {
  COMPANY: companyEditSections.flatMap(section => section.fields),
  DRIVER: [['driving_license', 'Driving licence', true], ['name', 'Driver name', true], ['mobile_no', 'Mobile number', true]],
  TRAILER: [['registration_number', 'Trailer registration number', true], ['weight', 'Weight'], ['trailer_type', 'Trailer type'], ['bdm_weight', 'BDM weight']],
  VEHICLE: [['registration_number', 'Vehicle registration number', true], ['weight', 'Weight'], ['bgk_weight', 'BGK weight'], ['head', 'Head']],
};

const assetKeys = { DRIVER: ['driver', 'drivers'], TRAILER: ['trailer', 'trailers'], VEHICLE: ['vehicle', 'vehicles'] } as const;
export function registrationEditRows(submission: RegistrationSubmission): Record<string, unknown>[] {
  const data = submission.data;
  if (submission.registration_type === 'COMPANY') {
    return [{
      ...data.company,
      name: data.company?.name || submission.company_name,
      registration_number_old: data.company?.registration_number_old || (!data.company?.registration_number_new ? submission.company_reg_no : ''),
    }];
  }
  const [single, list] = assetKeys[submission.registration_type];
  const rows = data[list];
  const legacy = data[single];
  return rows?.length ? rows.map(row => ({ ...row })) : legacy ? [{ ...legacy }] : [{}];
}

export function registrationEditUpdate(submission: RegistrationSubmission, input: unknown) {
  const current = registrationEditRows(submission);
  if (!Array.isArray(input) || input.length !== current.length) throw new Error('The number of registration entries changed. Reopen Edit and try again.');

  const rows = current.map((row, index) => {
    const changes = input[index];
    if (!changes || typeof changes !== 'object' || Array.isArray(changes)) throw new Error('Invalid registration details.');
    const next: Record<string, string> = {};
    for (const [key, label, required] of registrationEditFields[submission.registration_type]) {
      const value = changes[key];
      if (typeof value !== 'string' || value.length > 500) throw new Error(`Enter a valid ${label.toLowerCase()}.`);
      const trimmed = value.trim();
      if (required && !trimmed) throw new Error(`${label} is required.`);
      if (key === 'contact_email' && trimmed && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed)) throw new Error('Enter a valid contact email.');
      if (trimmed || Object.hasOwn(row, key)) next[key] = trimmed;
    }
    return next;
  });

  const data = { ...submission.data };
  if (submission.registration_type === 'COMPANY') {
    const company = rows[0];
    const registrationNumber = (company.registration_number_old || company.registration_number_new || '').toUpperCase();
    if (!registrationNumber) throw new Error('Enter an old or new company registration number.');
    company.name = company.name.toUpperCase();
    if (company.registration_number_old) company.registration_number_old = company.registration_number_old.toUpperCase();
    data.company = { ...data.company, ...company, registration_number: registrationNumber };
    return { data, company_name: company.name, company_reg_no: registrationNumber };
  }
  const [single, list] = assetKeys[submission.registration_type];
  const assets = rows.map((row, index) => ({ ...current[index], ...row }));
  return { data: { ...data, [list]: assets, ...(Object.hasOwn(data, single) ? { [single]: { ...data[single], ...rows[0] } } : {}) } };
}
