import type { Browser, Page } from 'playwright-core';
import { launchBrowser, ORIGIN } from '../scheduler/automation.js';

export type UploadIdentity = { entity: string; filename: string; upload_id?: string | null; expected_rows: number; existing_upload_ids?: string[]; upload_started_at?: string | null };
export type UploadResult = { state: 'UPLOADED' | 'FAILED' | 'UNKNOWN'; message: string; retryable?: boolean };
export type Verification = { state: 'SUCCESS' | 'FAILED' | 'PROCESSING' | 'UNKNOWN' | 'MISSING'; message: string;
  failedRows?: number[]; uploadId?: string; successCount?: number; errorCount?: number; readyForScheduler?: boolean; retryable?: boolean };
type Credentials = { username: string; password: string };
const ENTRY = `${ORIGIN}/administration/data_entry`;
const UPLOAD = `${ORIGIN}/administration/data_entry_upload_ajax`;
const LIST = `${ORIGIN}/administration/data_entry_uploads_list_ajax`;
const MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

export function cleanMessage(value: unknown): string {
  return typeof value === 'string' ? value.replace(/<[^>]*>/g, '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 350) : '';
}

export function verifyUploadRows(results: unknown[], job: UploadIdentity): Verification {
  const matches = results.filter((row: any) => row && (row.original_name === job.filename || row.filename === job.filename)
    && (!job.upload_id || String(row._id) === job.upload_id)
    && !(job.existing_upload_ids || []).includes(String(row._id))
    && (!job.upload_started_at || (() => {
      const uploaded = row.t?.uploaded?.$date || row.t?.uploaded || row.uploaded;
      const timestamp = Date.parse(String(uploaded || ''));
      return Number.isFinite(timestamp) && timestamp >= Date.parse(job.upload_started_at!) - 5000;
    })())) as any[];
  if (!matches.length) return { state: 'MISSING', message: 'Waiting for this reference file to appear in CargoMove.' };
  if (matches.length !== 1) return { state: 'UNKNOWN', message: 'Multiple matching CargoMove uploads were found. Review the file before retrying.' };
  const row = matches[0];
  const status = String(row.status || '').toLowerCase();
  const rawMessage = row.message?.[status];
  const message = cleanMessage(rawMessage);
  const success = message.match(/\bSuccessCount\s*:\s*(\d+)\b(?!\.\d)/i);
  const errors = message.match(/\bErrorCount\s*:\s*(\d+)\b(?!\.\d)/i);
  const successCount = success ? Number(success[1]) : undefined;
  const errorCount = errors ? Number(errors[1]) : undefined;
  const details = { uploadId: typeof row._id === 'string' ? row._id : undefined, successCount, errorCount };
  if (['success', 'processed', 'done'].includes(status)) {
    if (job.expected_rows > 0 && successCount === job.expected_rows && errorCount === 0)
      return { ...details, state: 'SUCCESS', message: `CargoMove processed all ${successCount} record(s).` };
    if ((errorCount ?? 0) > 0 || successCount !== undefined && successCount !== job.expected_rows)
      return { ...details, state: 'FAILED', message: `CargoMove processing failed or was incomplete. ${message}`.slice(0, 500) };
    return { ...details, state: 'UNKNOWN', message: 'CargoMove reports success, but full processing counts could not be verified.' };
  }
  if (/error|fail/.test(status)) {
    // Read the full error list before shortening the display message. Never infer missing rows.
    const failedRows = typeof rawMessage === 'string' && successCount && errorCount
      && successCount + errorCount === job.expected_rows
      ? Array.from(rawMessage.matchAll(/(?:Errors\s*:|;)\s*Row\s+(\d+)\s*:/gi), match => Number(match[1]))
      : [];
    const valid = errorCount && failedRows.length <= errorCount && new Set(failedRows).size === failedRows.length
      && failedRows.every(n => n >= 2 && n <= job.expected_rows + 1);
    return { ...details, ...(valid && failedRows.length ? { failedRows } : {}), state: 'FAILED', message: `Failed to upload/process this file in CargoMove. ${message}`.slice(0, 500) };
  }
  if (status === 'not_processed') return { ...details, state: 'PROCESSING', readyForScheduler: true, message: 'File uploaded. Waiting for CargoMove processing.' };
  if (['processing_started', 'processing'].includes(status)) return { ...details, state: 'PROCESSING', message: 'CargoMove is processing this file.' };
  return { ...details, state: 'UNKNOWN', message: 'CargoMove returned an unrecognized file status. Check the existing upload before retrying.' };
}

class PortalHttpError extends Error {
  constructor(readonly status: number) { super(`HTTP ${status}`); }
}

// Only wrap browser startup and read-only operations. Never repeat a login,
// database transition or upload, even if its response was lost.
async function retryRead<T>(read: () => Promise<T>, deadline: number): Promise<T> {
  try {
    return await read();
  } catch (error) {
    if (error instanceof PortalHttpError && error.status < 500 && error.status !== 408) throw error;
    if (Date.now() + 5000 >= deadline) throw error;
    await new Promise(resolve => setTimeout(resolve, 750));
    if (Date.now() >= deadline) throw error;
    return read();
  }
}

async function portal<T>(credentials: Credentials, work: (page: Page, armUpload: () => void) => Promise<T>, launch = launchBrowser, budgetMs = 65000,
  stage: (step: string) => void = () => {}): Promise<T> {
  const deadline = Date.now() + budgetMs;
  let browser: Browser | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let expired = false;
  const execute = async () => {
    stage('starting the server browser');
    const launched = await retryRead(launch, deadline);
    if (expired) { await launched.close().catch(() => {}); throw new Error('Browser deadline expired'); }
    browser = launched;
    const context = await browser.newContext({ serviceWorkers: 'block', timezoneId: 'Asia/Kuala_Lumpur' });
    let armed = false;
    let sent = false;
    await context.route('**/*', route => {
      const request = route.request();
      const url = new URL(request.url());
      const read = ['GET', 'HEAD'].includes(request.method());
      const login = url.href === `${ORIGIN}/user/login` && request.method() === 'POST';
      const listing = url.href === LIST && request.method() === 'POST';
      const upload = url.href === UPLOAD && request.method() === 'POST' && armed && !sent;
      const navigation = ['/', '/bookings', '/administration/data_entry'].includes(url.pathname);
      const asset = /\.(?:js|css|woff2?|ttf|eot|svg|png|jpe?g|gif|ico|webp)$/i.test(url.pathname);
      const allowed = !expired && url.origin === ORIGIN && (login || listing || upload || read && (navigation || asset))
        && !/run_scheduled_task|data_entry_save|delete|update/i.test(url.pathname);
      if (allowed && upload) sent = true;
      return allowed ? route.continue() : route.abort();
    });
    const page = await context.newPage();
    page.setDefaultTimeout(15000);
    page.setDefaultNavigationTimeout(20000);
    const navigate = (url: string) => retryRead(async () => {
      const response = await page.goto(url, { waitUntil: 'domcontentloaded' });
      if (!response?.ok()) throw new PortalHttpError(response?.status() ?? 0);
    }, deadline);
    stage('opening the CargoMove login page');
    await navigate(ORIGIN);
    stage('finding the CargoMove login form');
    const form = page.locator(`form[action="${ORIGIN}/user/login"]`);
    await form.locator('#materialFormUsername').fill(credentials.username);
    await form.locator('#materialFormLoginPasswordEx').fill(credentials.password);
    stage('signing in to CargoMove');
    await Promise.all([
      page.waitForNavigation({ waitUntil: 'domcontentloaded' }),
      form.locator('button[type="submit"]').click(),
    ]);
    if (new URL(page.url()).origin !== ORIGIN || await page.locator('input[type="password"]').count()) throw new Error();
    stage('opening CargoMove Data Entry');
    await navigate(ENTRY);
    if (new URL(page.url()).origin !== ORIGIN || new URL(page.url()).pathname !== '/administration/data_entry'
      || await page.locator('input[type="password"]').count()) throw new Error();
    return await work(page, () => { if (expired) throw new Error('Upload deadline expired'); armed = true; });
  };
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => { expired = true; reject(new Error('CargoMove browser deadline expired')); }, budgetMs);
  });
  try {
    return await Promise.race([execute(), timeout]);
  } finally {
    expired = true;
    if (timer) clearTimeout(timer);
    await browser?.close().catch(() => {});
  }
}

export async function uploadWorkbook(credentials: Credentials, job: UploadIdentity, buffer: Buffer,
  beforeUpload: (evidence?: { existingUploadIds: string[]; startedAt: string }) => Promise<void>, launch = launchBrowser, budgetMs = 65000): Promise<UploadResult> {
  let dispatched = false;
  let step = 'validating the workbook filename and type';
  const deadline = Date.now() + budgetMs;
  try {
    if (!['vehicle', 'trailer', 'driver'].includes(job.entity) || !/^[A-Za-z0-9_ .:\-]+\.xlsx$/.test(job.filename)) throw new Error();
    return await portal(credentials, async (page, armUpload) => {
      step = 'selecting Malaysia in Data Entry';
      await page.locator('#jmd-country').selectOption('MY');
      step = `opening the ${job.entity} tab`;
      await page.locator(`a[href="#pane-${job.entity}"]`).click();
      const pane = page.locator(`#pane-${job.entity}`);
      await pane.waitFor({ state: 'visible' });
      step = 'attaching the workbook';
      await pane.locator(`#file-${job.entity}`).setInputFiles({ name: job.filename, mimeType: MIME, buffer });
      step = 'reading CargoMove Recent uploads';
      const baseline = await retryRead(async () => {
        const listing = await page.evaluate(async ({ endpoint, entity }) => {
          const response = await fetch(endpoint, {
            method: 'POST', signal: AbortSignal.timeout(10000),
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({ entity, country: 'MY' }).toString(),
          });
          if (!response.ok) return { status: response.status };
          const data = await response.json();
          if (!data.state || !Array.isArray(data.results)) throw new Error('Listing unavailable');
          return { ids: data.results.map((row: { _id?: unknown }) => String(row._id || '')).filter(Boolean) };
        }, { endpoint: LIST, entity: job.entity });
        if (listing.status !== undefined) throw new PortalHttpError(listing.status);
        return listing.ids;
      }, deadline);
      if (Date.now() >= deadline) throw new Error();
      step = 'saving the upload record';
      await beforeUpload({ existingUploadIds: baseline, startedAt: new Date().toISOString() });
      dispatched = true;
      armUpload();
      const [response] = await Promise.all([
        page.waitForResponse(response => response.url() === UPLOAD && response.request().method() === 'POST', { timeout: 30000 }),
        pane.locator(`.btn-upload[data-entity="${job.entity}"]`).click(),
      ]);
      const body = await response.json().catch(() => null);
      if (response.ok() && [true, 1].includes(body?.state)) return { state: 'UPLOADED', message: 'File uploaded to CargoMove. Preparing processing.' };
      if (body?.state === false) return { state: 'FAILED', message: `Failed to upload this file in CargoMove. ${cleanMessage(body.message)}` };
      return { state: 'UNKNOWN', message: 'CargoMove upload acceptance could not be confirmed. Check the existing file before retrying.' };
    }, launch, budgetMs, value => { step = value; });
  } catch (error) {
    const detail = error instanceof PortalHttpError ? ` (HTTP ${error.status})`
      : Date.now() >= deadline || error instanceof Error && error.name === 'TimeoutError' ? ' (timed out)' : '';
    return dispatched
      ? { state: 'UNKNOWN', message: 'The CargoMove upload response was interrupted. Check the existing file before retrying.' }
      : { state: 'FAILED', message: `Failed while ${step}${detail}. No upload was sent. Retry from the queue.`, retryable: true };
  }
}

export async function verifyWorkbook(credentials: Credentials, job: UploadIdentity, launch = launchBrowser, budgetMs = 65000): Promise<Verification> {
  try {
    return await portal(credentials, async page => {
      const response = await page.request.post(LIST, { form: { entity: job.entity, country: 'MY' }, maxRedirects: 0, maxRetries: 0, timeout: 15000 });
      const data = await response.json().catch(() => null);
      if (!response.ok() || !data?.state || !Array.isArray(data.results)) throw new Error();
      return verifyUploadRows(data.results, job);
    }, launch, budgetMs);
  } catch {
    return { state: 'UNKNOWN', retryable: true, message: 'CargoMove file verification is temporarily unavailable. The existing upload will be checked again; no file was uploaded again.' };
  }
}
