import { adminClient, readSession, requestBody } from '../../api/_runtime.js';
import { registrationEditUpdate } from '../../shared/registration-edit.js';
import type { RegistrationSubmission } from '../../src/types/index.js';

export default async function editRegistration(request: any, response: any) {
  response.setHeader('Cache-Control', 'no-store');
  if (request.method !== 'PATCH') return response.status(405).json({ error: 'Method not allowed.' });
  if (readSession(request)?.type !== 'ADMIN') return response.status(401).json({ error: 'Authentication required.' });
  if (request.headers?.['x-cargomove-confirm'] !== 'edit-registration') return response.status(403).json({ error: 'Invalid registration edit request.' });

  const body = await requestBody(request).catch(() => null);
  if (typeof body?.id !== 'string' || !body.id || typeof body.updatedAt !== 'string' || !body.updatedAt || !Array.isArray(body.rows)) {
    return response.status(400).json({ error: 'Registration details are missing. Refresh the queue and reopen Edit.' });
  }
  const client = adminClient();
  if (!client) return response.status(503).json({ error: 'Registration storage is unavailable.' });

  const conflict = 'This registration or its linked company changed while you were editing. Refresh the queue and reopen Edit.';
  const current = await client.from('registration_submissions').select('*').eq('id', body.id).timeout(8000).maybeSingle();
  if (current.error) return response.status(502).json({ error: 'Unable to read the registration. Try again.' });
  if (!current.data) return response.status(404).json({ error: 'This registration is no longer in the queue.' });
  const submission = current.data as RegistrationSubmission;
  if (submission.status !== 'PENDING') return response.status(409).json({ error: 'Only pending registrations can be edited.' });
  if (submission.updated_at !== body.updatedAt) return response.status(409).json({ error: conflict });
  const uploadState = submission.cargomove_upload?.state;
  if (uploadState && uploadState !== 'FAILED' && uploadState !== 'SUCCESS') {
    return response.status(409).json({ error: 'Verify the active CargoMove upload before editing this registration.' });
  }

  let update;
  try {
    update = registrationEditUpdate(submission, body.rows);
  } catch (error) {
    return response.status(422).json({ error: error instanceof Error ? error.message : 'Invalid registration details.' });
  }
  if (body.cargoMoveId !== undefined) {
    const { companyId, companyUpdatedAt, value } = body.cargoMoveId ?? {};
    if (typeof companyId !== 'string' || !companyId || companyId !== submission.company_id
      || typeof companyUpdatedAt !== 'string' || !Number.isFinite(Date.parse(companyUpdatedAt))
      || typeof value !== 'string' || !value.trim() || value.length > 500) {
      return response.status(422).json({ error: 'Enter a valid CargoMove ID for the linked company.' });
    }
    const saved = await client.rpc('edit_registration_cargomove_id', {
      p_submission_id: submission.id,
      p_submission_updated_at: body.updatedAt,
      p_company_id: companyId,
      p_company_updated_at: companyUpdatedAt,
      p_cargomove_id: value.trim(),
      p_data: update.data,
      p_company_name: update.company_name ?? null,
      p_company_reg_no: update.company_reg_no ?? null,
    });
    if (saved.error?.code === 'P0001') return response.status(409).json({ error: 'The database blocked this edit. Refresh the queue and check the upload status.' });
    if (saved.error) return response.status(502).json({ error: 'Unable to save the CargoMove ID and registration details. Try again.' });
    if (!saved.data) return response.status(409).json({ error: conflict });
    return response.json(saved.data);
  }
  const saved = await client.from('registration_submissions').update(update)
    .eq('id', submission.id).eq('status', 'PENDING').eq('updated_at', body.updatedAt).select('*').timeout(8000).maybeSingle();
  if (saved.error?.code === 'P0001') return response.status(409).json({ error: 'The database blocked this edit. Refresh the queue and check the upload status.' });
  if (saved.error) return response.status(502).json({ error: 'Unable to save the registration. Try again.' });
  if (!saved.data) return response.status(409).json({ error: conflict });
  return response.json(saved.data);
}
