import * as XLSX from 'xlsx';
import { adminClient, readSession, requestBody } from '../../api/_runtime.js';
import { allowedOrigin, schedulerAdmin } from '../scheduler/access.js';
import runScheduler from '../scheduler/handler.js';
import { SCHEDULER_ID } from '../scheduler/targets.js';
import { buildExcelRowData, validateSubmissionsForExport, type ExcelContext } from '../../shared/registration-excel.js';
import type { RegistrationSubmission } from '../../src/types/index.js';
import { uploadWorkbook, verifyWorkbook, type Verification } from './automation.js';
import { COMPANY_REGISTRATION_REQUIRED } from '../../shared/registration-eligibility.js';
import { registrationUploadBlockReason } from './eligibility.js';

type Job = { id: string; submission_id: string; entity: string; scheduler_id: string; state: string; filename: string;
  expected_rows: number; upload_id?: string; scheduler_run_id?: string; updated_at: string; created_at: string; success_count?: number; error_count?: number };
const dependencies = { adminClient, readSession, uploadWorkbook, verifyWorkbook, runScheduler };

export function createRegistrationUploadsHandler(deps = dependencies, options: { deadline?: number } = {}) {
  return async function registrationUploads(request: any, response: any) {
    response.setHeader('Cache-Control', 'no-store');
    const fail = (code: number, error: string, extra: Record<string, unknown> = {}) => response.status(code).json({ error, ...extra });
    if (request.method !== 'POST') { response.setHeader('Allow', 'POST'); return fail(405, 'Method not allowed.'); }
    const access = await schedulerAdmin(request, deps);
    if ('code' in access) return fail(access.code, access.message);
    if (!allowedOrigin(request.headers.origin) || request.headers['x-cargomove-confirm'] !== 'registration-upload'
      || request.headers['sec-fetch-site'] === 'cross-site') return fail(403, 'Request origin or confirmation is invalid.');
    const body = await requestBody(request).catch(() => null) as Record<string, unknown> | null;
    if (!body || Array.isArray(body) || !['start', 'check'].includes(String(body.action))
      || Object.keys(body).some(key => !['action', 'submissionId', 'submissionIds', 'jobId'].includes(key))) return fail(400, 'Choose a registration upload action.');
    const username = process.env.CARGOMOVE_USERNAME, password = process.env.CARGOMOVE_PASSWORD;
    if (!username || !password) return fail(503, 'CargoMove server credentials are not configured.');
    const credentials = { username, password };
    const { client, session } = access;
    let job: Job | undefined;
    let token: string | undefined;
    const incomplete: string[] = [];
    const registrationFailures: { submissionId: string; message: string }[] = [];
    const transition = async (state: string, message: string, extra: Record<string, unknown> = {}) => {
      const result = await client.rpc<Job>('transition_registration_upload_batch', {
        p_id: job!.id, p_token: token, p_state: state, p_message: message, ...extra,
      });
      if (result.error || !result.data) throw new Error();
      job = result.data;
    };
    const reply = async (nextCheckMs = 3000, download?: { filename: string; base64: string }, blocked = false, retryable = false, deferred = false) => {
      const members = await client.from('registration_uploads').select('submission_id').eq('batch_id', job!.id).timeout(8000);
      const ids = members.data?.length ? members.data.map((member: any) => member.submission_id) : [job!.submission_id];
      const rows = await Promise.all(ids.map((id: string) => client.from('registration_submissions').select('*').eq('id', id).timeout(8000).maybeSingle()));
      if (members.error || rows.some((row: any) => row.error || !row.data)) return fail(503, 'Upload progress was saved, but the registration could not be refreshed. Check its existing upload.');
      // Lease tokens and upstream account/session data never reach the browser.
      return response.status(200).json({ submission: rows[0].data, submissions: rows.map((row: any) => row.data), incomplete, registrationFailures, nextCheckMs, ...(download ? { download } : {}), ...(blocked ? { blocked: true } : {}), ...(retryable ? { retryable: true } : {}), ...(deferred ? { deferred: true } : {}) });
    };
    try {
      if (body.action === 'start') {
        const ids = body.submissionIds ?? (body.submissionId ? [body.submissionId] : []);
        if (!Array.isArray(ids) || ids.length < 1 || ids.length > 100 || ids.some(id => typeof id !== 'string' || !id || id.length > 150) || body.jobId !== undefined)
          return fail(400, 'Select a registration.');
        const eligible: string[] = [];
        const preflightPorts = await client.from('port_configs').select('*').limit(1000).timeout(8000);
        if (preflightPorts.error) return fail(503, 'Port configuration could not be loaded.');
        const uniqueIds = [...new Set(ids)] as string[];
        // Bound concurrency so a larger selection fits the function's time budget.
        for (let offset = 0; offset < uniqueIds.length; offset += 8) {
          const checked = await Promise.all(uniqueIds.slice(offset, offset + 8).map(async id => {
            const source = await client.from('registration_submissions').select('*').eq('id', id).timeout(8000).maybeSingle();
            const sub = source.data as RegistrationSubmission | null;
            if (source.error) throw new Error('Registration could not be loaded. Please retry.');
            if (!sub) {
              const message = `${id}: registration unavailable.`;
              incomplete.push(message); registrationFailures.push({ submissionId: id, message });
              return null;
            }
            const reason = await registrationUploadBlockReason(client, sub, preflightPorts.data || []);
            if (reason) {
              const message = `${sub.reference_no}: ${reason}`;
              incomplete.push(message); registrationFailures.push({ submissionId: id, message });
              return null;
            }
            return id;
          }));
          eligible.push(...checked.filter((id): id is string => !!id));
        }
        if (!eligible.length) return fail(409, incomplete.join('\n'), { incomplete, registrationFailures });
        const acquired = await client.rpc<{ job: Job; token?: string; submissions: RegistrationSubmission[]; existing: boolean }>('begin_registration_upload_batch', {
          p_actor: session.id, p_submission_ids: eligible,
        });
        if (acquired.error || !acquired.data) {
          const reason = [COMPANY_REGISTRATION_REQUIRED].find(message => acquired.error?.message?.includes(message));
          if (reason) return fail(409, reason, { incomplete, registrationFailures });
          const detail = acquired.error?.message || '';
          const schemaMissing = ['PGRST202', '42883', '42P01', '42703'].includes(acquired.error?.code || '');
          const schedulerMissing = detail.includes('Configure the saved file-upload processing scheduler');
          const conflict = detail.includes('Select Pending asset registrations')
            || detail.includes('Some registrations already have upload attempts')
            || detail.includes('Another upload owns this batch')
            || detail.includes('Use one workbook per registration type');
          const errorCode = schemaMissing ? 'UPLOAD_SCHEMA_NOT_READY' : schedulerMissing ? 'UPLOAD_SCHEDULER_NOT_CONFIGURED'
            : conflict ? 'UPLOAD_SELECTION_CHANGED' : 'UPLOAD_START_FAILED';
          const message = schemaMissing ? 'Registration-upload database functions are unavailable. Apply the registration-upload migrations.'
            : schedulerMissing ? 'Configure an enabled process_file_uploads scheduler for registration Excel uploads.'
            : conflict ? 'The selection changed or includes an existing upload. Refresh the registrations and check their current results before retrying.'
            : 'The database could not create the registration upload job. Check the server error code before retrying.';
          console.error('Registration upload could not start:', errorCode, acquired.error?.code || 'NO_DATABASE_CODE');
          return fail(conflict ? 409 : 503, `${message} [${errorCode}]`, { errorCode, incomplete, registrationFailures });
        }
        job = acquired.data.job;
        token = acquired.data.token;
        if (acquired.data.existing || !token) return reply();
        const subs = acquired.data.submissions;
        const companies = [];
        for (const companyId of new Set(subs.map(sub => sub.company_id))) {
          const approval = await client.rpc<string>('registration_upload_company_block_reason', { p_company_id: companyId });
          if (approval.error) throw new Error('Company registration could not be verified. Please retry.');
          if (approval.data) {
            await transition('FAILED', approval.data);
            return reply(3000, undefined, true);
          }
          const company = await client.from('companies').select('*').eq('id', companyId).timeout(8000).maybeSingle();
          if (company.error || !company.data) throw new Error('Company unavailable');
          companies.push(company.data);
        }
        const ports = await client.from('port_configs').select('*').limit(1000).timeout(8000);
        if (ports.error) {
          await transition('FAILED', 'Failed to prepare the CargoMove upload. The company or port configuration could not be loaded.');
          return reply(3000, undefined, false, true);
        }
        const context: ExcelContext = { companies, ports: ports.data || [], depots: [] };
        const validation = validateSubmissionsForExport(subs, context);
        const sheets = subs.map(sub => buildExcelRowData([sub], context));
        const headers = sheets[0].headers;
        const rows = sheets.flatMap(sheet => sheet.rows);
        const rowOwners = sheets.flatMap((sheet, index) => sheet.rows.map(() => subs[index].id));
        const validRows = sheets.every(sheet => sheet.rows.length > 0) && rows.length <= 1000 && rows.every(row => {
          const required = job!.entity === 'driver' ? ['DRIVINGLICENSE', 'MOBILENO', 'NAME'] : ['REGISTRATION', 'WEIGHT'];
          return required.every(key => String(row[key] || '').trim())
            && (job!.entity === 'driver' || Number.isFinite(Number(row.WEIGHT)) && Number(row.WEIGHT) >= 0)
            && row.PORTS.split(',').filter(Boolean).every(id => /^[a-f0-9]{24}$/i.test(id));
        });
        if (!validation.valid || !validRows) {
          await transition('FAILED', 'Failed to prepare the CargoMove upload. Check company IDs, required registration fields, weights and configured port IDs.');
          return reply();
        }
        const workbook = XLSX.utils.book_new();
        XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([[...headers], ...rows.map(row => headers.map(header => row[header] ?? ''))]), 'Sheet1');
        const buffer = XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
        if (buffer.length > 2 * 1024 * 1024) {
          await transition('FAILED', 'The registration workbook exceeds the 2 MB upload limit. Split the registration before uploading.');
          return reply();
        }
        const outcome = await deps.uploadWorkbook(credentials, job, buffer, async (evidence) => {
          await transition('UPLOADING', 'Uploading the merged registration workbook to CargoMove.', { p_expected_rows: rows.length,
            ...(subs.length > 1 ? { p_row_owners: rowOwners } : {}),
            ...(evidence ? { p_existing_upload_ids: evidence.existingUploadIds, p_upload_started_at: evidence.startedAt } : {}) });
        });
        await transition(outcome.state, outcome.message, outcome.state === 'FAILED' ? { p_success_count: 0, p_error_count: 0 } : {});
        return reply(1000, { filename: job.filename, base64: buffer.toString('base64') }, false, !!outcome.retryable);
      }
      if (typeof body.jobId !== 'string' || !SCHEDULER_ID.test(body.jobId) || body.submissionId !== undefined || body.submissionIds !== undefined)
        return fail(400, 'Choose an existing upload to verify.');
      const acquired = await client.rpc<{ job: Job; token?: string; busy?: boolean }>('claim_registration_upload_batch', { p_actor: session.id, p_id: body.jobId });
      if (acquired.error || !acquired.data) return fail(409, 'Unable to verify this upload. Refresh the registration queue.');
      job = acquired.data.job;
      token = acquired.data.token;
      if (acquired.data.busy || !token || ['SUCCESS', 'FAILED'].includes(job.state)) return reply();
      if (options.deadline && Date.now() + 15_000 >= options.deadline) {
        await transition(job.state, 'The execution time budget is nearly exhausted. The saved upload will resume automatically.');
        return reply(5000, undefined, false, false, true);
      }
      const result = await deps.verifyWorkbook(credentials, job);
      // A failed read does not make a known accepted upload uncertain. Preserve
      // its durable state so a later read can verify it without uploading again.
      if (result.retryable && ['UPLOADED', 'PROCESSING'].includes(job.state)) {
        await transition(job.state, result.message);
        return reply(5000, undefined, false, false, true);
      }
      const extra = (value: Verification) => ({
        p_upload_id: value.uploadId ?? null, p_success_count: value.successCount ?? null, p_error_count: value.errorCount ?? null,
      });
      if (['SUCCESS', 'FAILED'].includes(result.state)) {
        await transition(result.state, result.message, { ...extra(result), ...(result.failedRows ? { p_failed_rows: result.failedRows } : {}) });
        return reply();
      }
      // Recover only a proven pre-dispatch scheduler failure, after the exact
      // accepted file is found still waiting. An ambiguous dispatch stays locked.
      if (job.state === 'UNKNOWN' && result.readyForScheduler && job.scheduler_run_id) {
        const recovered = await client.rpc<Job>('recover_registration_upload_scheduler_failure', { p_id: job.id, p_token: token });
        if (recovered.error) return fail(503, 'Unable to reconcile the saved scheduler failure. Apply the registration-upload scheduler recovery migration.');
        if (recovered.data) job = recovered.data;
      }
      if (job.state === 'UNKNOWN') {
        await transition('UNKNOWN', result.retryable ? result.message
          : 'The existing file was checked, but its earlier scheduler dispatch remains uncertain. No scheduler was requested again.', extra(result));
        return reply(5000, undefined, true);
      }
      // Only a known accepted upload can request a scheduler. UNKNOWN never redispatches.
      if (job.state === 'UPLOADED' && result.readyForScheduler) {
        const members = await client.from('registration_uploads').select('submission_id').eq('batch_id', job.id).timeout(8000);
        if (members.error) throw new Error('Batch unavailable');
        for (const member of members.data?.length ? members.data : [{ submission_id: job.submission_id }]) {
          const source = await client.from('registration_submissions').select('company_id,status').eq('id', member.submission_id).timeout(8000).maybeSingle();
          const approval = source.error || !source.data ? null
            : await client.rpc<string>('registration_upload_company_block_reason', { p_company_id: source.data.company_id });
          if (!approval || approval.error || approval.data || source.data?.status !== 'PENDING') {
            await transition('UPLOADED', approval?.data || 'Processing is blocked because a registration or its parent company changed.');
            return reply(3000, undefined, true);
          }
        }
        const saved = await client.from('cargomove_schedulers').select('id,worker_name,enabled').eq('id', job.scheduler_id).timeout(8000).maybeSingle();
        if (saved.error || !saved.data?.enabled || saved.data.worker_name !== 'process_file_uploads') {
          await transition('UPLOADED', 'File uploaded. Configure the saved process_file_uploads scheduler before processing can start.', extra(result));
          return reply(5000, undefined, true, false, true);
        }
        if (options.deadline && Date.now() + 20_000 >= options.deadline) {
          await transition('UPLOADED', 'File uploaded. Processing will resume automatically because the execution time budget is nearly exhausted.', extra(result));
          return reply(5000, undefined, false, false, true);
        }
        await transition('DISPATCHING', 'Requesting the saved CargoMove file processing scheduler.', extra(result));
        const schedulerResponse = { code: 200, body: null as any, setHeader() {},
          status(code: number) { this.code = code; return this; }, json(value: any) { this.body = value; return this; } };
        await deps.runScheduler({ ...request, body: { schedulerId: job.scheduler_id },
          headers: { ...request.headers, 'x-cargomove-confirm': 'run-scheduler' } }, schedulerResponse);
        const executionId = schedulerResponse.body?.executionId;
        const runExtra = typeof executionId === 'string' && SCHEDULER_ID.test(executionId) ? { p_scheduler_run_id: executionId } : {};
        if (schedulerResponse.body?.status === 'trigger_requested') {
          await transition('PROCESSING', 'Processing requested. Waiting for this file’s verified result.', runExtra);
          return reply(5000);
        }
        if (runExtra.p_scheduler_run_id && schedulerResponse.body?.status === 'failed') {
          const audit = await client.from('cargomove_scheduler_runs').select('status,dispatch_at')
            .eq('id', runExtra.p_scheduler_run_id).timeout(8000).maybeSingle();
          if (!audit.error && audit.data?.status === 'FAILED' && audit.data.dispatch_at === null) {
            await transition('UPLOADED', `File uploaded; the processing scheduler did not dispatch. ${String(schedulerResponse.body?.message || 'Check CargoMove scheduler access.').slice(0, 250)}`, runExtra);
            return reply(10000, undefined, false, false, true);
          }
        }
        if ([409, 429].includes(schedulerResponse.code) && !executionId) {
          // Shared cooldown / another active request: no dispatch occurred for this job.
          // Unresolved global UNKNOWN outcomes need operator reconciliation.
          if (/uncertain|unknown/i.test(schedulerResponse.body?.message || '')) {
            await transition('UPLOADED', 'File uploaded. A previous shared scheduler request needs review before processing can be requested.');
            return reply(10000, undefined, true, false, true);
          }
          await transition('UPLOADED', 'File uploaded. Waiting for the shared scheduler to become available.');
          return reply(schedulerResponse.code === 429 ? 30000 : 10000);
        }
        await transition('UNKNOWN', 'CargoMove processing could not be confirmed. Check this uploaded file before retrying.', runExtra);
        return reply();
      }
      const waitingForListing = result.state === 'MISSING' && Date.now() - Date.parse(job.created_at) < 60000 && job.state === 'UPLOADED';
      // Age alone cannot turn an identified not_processed/processing file into
      // UNKNOWN. CargoMove may legitimately wait for its own scheduled worker.
      const nextState = waitingForListing || job.state === 'UPLOADED' && result.state === 'PROCESSING'
        ? 'UPLOADED' : result.state === 'UNKNOWN' || result.state === 'MISSING' ? 'UNKNOWN' : 'PROCESSING';
      await transition(nextState, result.message, extra(result));
      return reply(5000);
    } catch {
      // Persisted dispatch markers and leases prevent replay after an interrupted function.
      if (job && token && job.state === 'PREPARING') {
        try { await transition('FAILED', 'Failed to prepare this CargoMove upload. No file was uploaded.'); return await reply(3000, undefined, false, true); } catch { /* Keep the durable lease. */ }
      }
      return fail(503, 'The upload result could not be confirmed. Refresh and check the existing upload before retrying.');
    }
  };
}

export default createRegistrationUploadsHandler();
