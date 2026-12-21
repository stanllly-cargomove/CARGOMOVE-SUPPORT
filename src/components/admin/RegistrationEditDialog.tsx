import { useEffect, useRef, useState, type FormEvent } from 'react';
import { createPortal } from 'react-dom';
import { AlertCircle, LoaderCircle, Save, X } from 'lucide-react';
import { companyEditSections, registrationEditFields, registrationEditRows } from '../../../shared/registration-edit';
import { getCompanyExternalId } from '../../services/companyHelper';
import { saveRegistrationDetails } from '../../services/storage';
import type { Company, RegistrationSubmission } from '../../types';

const inputClass = 'mt-1.5 h-10 w-full rounded-lg border border-slate-300 bg-white px-3 text-sm font-normal text-slate-900 shadow-xs outline-none placeholder:text-slate-400 focus:border-sky-600 focus:ring-2 focus:ring-sky-200 disabled:bg-slate-100';

export function RegistrationEditDialog({ submission, company, onClose, onSaved }: {
  submission: RegistrationSubmission;
  company?: Company;
  onClose: () => void;
  onSaved: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const fields = registrationEditFields[submission.registration_type];
  const rows = registrationEditRows(submission);
  const type = submission.registration_type[0] + submission.registration_type.slice(1).toLowerCase();
  const idInfo = company && getCompanyExternalId(company);
  const previousId = idInfo?.active_id_value ?? '';
  const sections = submission.registration_type === 'COMPANY'
    ? companyEditSections.map(section => ({ ...section, index: 0 }))
    : rows.map((_, index) => ({ index, fields, title: rows.length > 1 ? `${type} ${index + 1}` : `${type} details` }));

  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving) return;
    const form = new FormData(event.currentTarget);
    const edited = rows.map((_, index) => Object.fromEntries(fields.map(([key]) => [key, String(form.get(`${index}-${key}`) ?? '')] as const)));
    const idValue = String(form.get('cargoMoveId') ?? '').trim();
    const idChanged = company && idValue !== previousId;
    if (idChanged && !idValue) {
      setError('Enter the CargoMove ID before saving.');
      return;
    }
    setSaving(true);
    setError('');
    try {
      await saveRegistrationDetails(submission, edited, idChanged ? {
        companyId: company.id, companyUpdatedAt: company.updated_at, value: idValue,
      } : undefined);
      onSaved();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Unable to save the registration. Try again.');
    } finally {
      setSaving(false);
    }
  }

  return createPortal(
    <dialog ref={dialog} aria-labelledby="registration-edit-title" onCancel={event => { event.preventDefault(); if (!saving) onClose(); }}
      className="m-auto max-h-[90dvh] w-[calc(100%-2rem)] max-w-3xl overflow-hidden rounded-2xl bg-white p-0 font-sans text-sm text-slate-900 shadow-2xl backdrop:bg-slate-950/65 backdrop:backdrop-blur-xs">
      <form onSubmit={save} className="flex max-h-[90dvh] flex-col">
        <header className="flex shrink-0 items-start justify-between gap-2 border-b border-slate-800 bg-slate-900 px-4 py-2.5 text-white sm:px-6">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <h2 id="registration-edit-title" className="font-semibold">Edit registration</h2>
              <span className="rounded-md bg-amber-200/15 px-2 font-medium text-amber-200">Pending</span>
            </div>
            <div className="mt-0.5 flex flex-wrap gap-x-3 text-slate-300">
              <span className="font-medium text-sky-200">{submission.reference_no}</span>
              <span>{type}</span>
              <span className="break-words [overflow-wrap:anywhere]">{submission.company_name}</span>
            </div>
          </div>
          <button type="button" aria-label="Close edit registration" disabled={saving} onClick={onClose} className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-slate-300 hover:bg-white/10 hover:text-white focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-300 disabled:opacity-50"><X aria-hidden="true" className="h-5 w-5" /></button>
        </header>
        <div className="min-h-0 overflow-y-auto overscroll-contain bg-slate-50 p-4 sm:px-6 sm:py-5">
          <section className="mb-4 rounded-xl border border-sky-200 bg-sky-50/80 px-4 py-3 sm:grid sm:grid-cols-2 sm:items-center sm:gap-5">
            <div>
              {idInfo ? <label htmlFor="registration-edit-cargomove-id" className="block font-semibold">CargoMove ID</label> : <h3 className="font-semibold">CargoMove ID</h3>}
              <p id="registration-edit-id-help" className="mt-1 text-slate-600">
                {idInfo ? 'Saved to Company Master and used by related registrations.' : 'This registration needs a linked Company Master record before an ID can be assigned.'}
              </p>
            </div>
            {idInfo && <div className="mt-3 min-w-0 sm:mt-0">
              <div id="registration-edit-id-type" className="font-medium text-sky-900">{idInfo.required_id_type}</div>
              <input id="registration-edit-cargomove-id" name="cargoMoveId" defaultValue={previousId} required={!!previousId} disabled={saving} maxLength={500}
                spellCheck={false} autoComplete="off" aria-describedby="registration-edit-id-type registration-edit-id-help" placeholder="Enter CargoMove ID" className={inputClass} />
            </div>}
          </section>
          <div className="space-y-3">
            {sections.map(({ fields: sectionFields, title, index }) => <fieldset key={title} disabled={saving} className="min-w-0 rounded-xl border border-slate-200 bg-white px-4 pb-4 pt-2 shadow-xs">
              <legend className="px-2 text-sm font-semibold text-slate-900">{title}</legend>
              <div className="grid gap-x-4 gap-y-3 sm:grid-cols-2">
                {sectionFields.map(([key, label, required]) => <label key={key} className="min-w-0 font-medium text-slate-700">
                  {label}
                  <input name={`${index}-${key}`} defaultValue={String(rows[index][key] ?? '')} required={required} type={key === 'contact_email' ? 'email' : 'text'} maxLength={500}
                    autoFocus={index === 0 && fields[0][0] === key} className={inputClass} />
                </label>)}
              </div>
            </fieldset>)}
          </div>
        </div>
        <footer className="shrink-0 border-t border-slate-200 bg-white px-4 py-3 sm:px-6 sm:py-4">
          {error && <p role="alert" className="mb-3 flex items-start gap-2 rounded-lg border border-rose-200 bg-rose-50 p-3 text-sm text-rose-800"><AlertCircle aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0" />{error}</p>}
          <div className="grid grid-cols-[1fr_auto] gap-2 sm:flex sm:justify-end">
            <button type="button" disabled={saving} onClick={onClose} className="min-h-10 rounded-lg border border-slate-300 px-4 text-sm font-semibold text-slate-700 hover:bg-slate-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-700 disabled:opacity-50">Cancel</button>
            <button type="submit" disabled={saving} className="inline-flex min-h-10 items-center justify-center gap-2 rounded-lg bg-sky-700 px-4 text-sm font-semibold text-white shadow-xs hover:bg-sky-800 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-700 disabled:opacity-50">
              {saving ? <LoaderCircle aria-hidden="true" className="h-4 w-4 animate-spin motion-reduce:animate-none" /> : <Save aria-hidden="true" className="h-4 w-4" />}
              {saving ? 'Saving…' : 'Save changes'}
            </button>
          </div>
        </footer>
      </form>
    </dialog>, document.body,
  );
}
