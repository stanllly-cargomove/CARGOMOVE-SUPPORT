// Real browser interactions against local intercepted fixtures. No external requests.
import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import * as XLSX from 'xlsx';
import { build } from 'esbuild';
import { uploadWorkbook, verifyWorkbook } from '../server-handlers/registration-uploads/automation.js';

test('admin storage persists manual Done while keeping the unverified CargoMove summary', async () => {
  const bundle = await build({ stdin: { resolveDir: process.cwd(), contents: `
    import {updateSubmissionStatusPersisted,startProtectedStorageSync} from './src/services/storage';
    window.markDone = () => updateSubmissionStatusPersisted('asset', 'DONE');
    startProtectedStorageSync();
  ` }, bundle: true, write: false, format: 'iife', platform: 'browser' });
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  try {
    const page = await browser.newPage();
    const writes: any[] = [];
    await page.route('**/*', route => {
      const url = new URL(route.request().url());
      assert.equal(url.origin, 'http://manual-completion.test');
      if (url.pathname === '/api/snapshot') return route.fulfill({ json: { companies: [], submissions: [], ports: [], depots: [], userRegistrations: [], guideline: null } });
      if (url.pathname === '/api/external-user-access') return route.fulfill({ json: { users: [] } });
      if (url.pathname === '/api/data/registration_submissions') {
        const row = route.request().postDataJSON(); writes.push(row);
        return route.fulfill({ json: row });
      }
      assert.equal(url.pathname, '/');
      return route.fulfill({ contentType: 'text/html', body: `<script>${bundle.outputFiles[0].text}</script>` });
    });
    await page.goto('http://manual-completion.test');
    await page.waitForFunction(() => localStorage.getItem('port_reg_companies_v1') !== null);
    for (const state of ['UPLOADED', 'PROCESSING', 'UNKNOWN', 'FAILED']) {
      const saved = await page.evaluate(async state => {
        localStorage.setItem('port_reg_initialized_v1', 'true');
        localStorage.setItem('port_reg_companies_v1', JSON.stringify([{ id: 'company', registration_status: 'DONE' }]));
        localStorage.setItem('port_reg_submissions_v1', JSON.stringify([{ id: 'asset', registration_type: 'VEHICLE',
          company_id: 'company', status: 'PENDING', data: {}, cargomove_upload: { id: 'upload', state } }]));
        await (window as any).markDone();
        return JSON.parse(localStorage.getItem('port_reg_submissions_v1')!)[0];
      }, state);
      assert.equal(saved.status, 'DONE');
      assert.equal(saved.cargomove_upload.state, state);
      assert.equal(writes.at(-1).status, 'DONE');
      assert.equal(writes.at(-1).cargomove_upload.state, state);
    }
    assert.equal(writes.length, 4);
  } finally { await browser.close(); }
});

test('verification budget includes browser startup and closes a browser that launches after expiry', async () => {
  let resolveLaunch!: (browser: any) => void;
  let closed = 0;
  const launched = new Promise<any>(resolve => { resolveLaunch = resolve; });
  const result = await verifyWorkbook({ username: 'fixture', password: 'fixture' },
    { entity: 'driver', filename: 'CMREG1_DRIVER.xlsx', expected_rows: 1 }, () => launched, 10);
  assert.equal(result.state, 'UNKNOWN');
  assert.equal(result.retryable, true, 'A timed-out read can be retried without replaying an upload');
  resolveLaunch({ close: async () => { closed++; }, newContext() { throw new Error('Expired verification must not open a context'); } });
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(closed, 1);
});

test('browser startup failures are retryable only before any upload dispatch marker', async () => {
  let marked = false;
  const result = await uploadWorkbook({ username: 'fixture', password: 'fixture' },
    { entity: 'driver', filename: 'CMREG1_DRIVER.xlsx', expected_rows: 1 }, Buffer.from('offline'),
    async () => { marked = true; }, async () => { throw new Error('Temporary browser startup failure'); });
  assert.equal(result.state, 'FAILED');
  assert.match(result.message, /starting the server browser/);
  assert.equal(result.retryable, true);
  assert.equal(marked, false);
});

test('Playwright selects each pane, attaches the workbook, reads a locked picker, and sends a single upload after its durable marker', async () => {
  for (const entity of ['vehicle', 'trailer', 'driver']) {
    const workbook = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([['REGISTRATION'], ['T/123']]), 'Sheet1');
    const buffer = XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' });
    let marker = 0, uploads = 0, aborted = 0, listings = 0, logins = 0;
    let failure = '';
    const filename = `CMREG400001 - CMREG400019_${entity.toUpperCase()}_ BY:cargomove-register.vercel.app.xlsx`;
    const launch = async () => {
      const browser = await chromium.launch({ channel: 'chrome', headless: true });
      const originalNewContext = browser.newContext.bind(browser);
      browser.newContext = async options => {
        const context = await originalNewContext(options);
        const originalRoute = context.route.bind(context);
        context.route = async (pattern, handler: any) => originalRoute(pattern, route => handler({
          request: () => route.request(), abort: () => { aborted++; return route.abort(); },
          continue: async () => {
            const request = route.request(), url = new URL(request.url());
            assert.equal(url.origin, 'https://www.cargomove.my');
            // Avoid redirects: browser redirect requests can bypass route interception.
            if (url.pathname === '/user/login') {
              logins++;
              return route.fulfill({ contentType: 'text/html', body: 'Authenticated fixture' });
            }
            if (url.pathname === '/administration/data_entry_uploads_list_ajax') {
              listings++;
              if (failure === 'forbidden') return route.fulfill({ status: 403 });
              if (entity === 'driver' && listings === 1) return route.fulfill({ status: 503 });
              return route.fulfill({ json: { state: true, results: [{ _id: 'old-error', original_name: filename }] } });
            }
            if (url.pathname === '/administration/data_entry_upload_ajax') {
              assert.equal(marker, 1, 'Persist dispatch intent before the browser can submit');
              uploads++;
              const payload = request.postDataJSON();
              assert.equal(payload.entity, entity); assert.equal(payload.filename, filename); assert.equal(payload.country, 'MY');
              assert.deepEqual(Buffer.from(payload.base64, 'base64'), buffer);
              return route.fulfill({ json: { state: true } });
            }
            if (url.pathname === '/administration/data_entry') return route.fulfill({ contentType: 'text/html', body: `
              <select id="jmd-country"><option value="MY">Malaysia</option></select>
              ${['vehicle', 'trailer', 'driver'].map(name => `<a href="#pane-${name}" onclick="event.preventDefault();document.querySelectorAll('section').forEach(p=>p.style.display='none');document.getElementById('pane-${name}').style.display='block'">${name}</a>
              <section id="pane-${name}" style="display:none"><input type="file" id="file-${name}" onchange="this.disabled=true"/>
              <button class="btn-upload" data-entity="${name}" onclick="send('${name}')">Upload</button></section>`).join('')}
              <script>function send(entity){const f=document.getElementById('file-'+entity).files[0],r=new FileReader();r.onload=()=>{
                const payload={entity,country:'MY',filename:f.name,base64:r.result.split('base64,')[1]};
                fetch('/administration/data_entry_upload_ajax',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)});
              };r.readAsDataURL(f);}
              fetch('/administration/run_scheduled_task?id=forbidden').catch(()=>{});
              fetch('https://foreign.example.test/collect').catch(()=>{});</script>` });
            if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: `<form action="https://www.cargomove.my/user/login" method="POST"><input id="materialFormUsername"/><input id="materialFormLoginPasswordEx" type="password"/><button type="submit">Login</button></form>` });
            if (url.pathname === '/bookings') return route.fulfill({ contentType: 'text/html', body: 'Bookings fixture' });
            assert.fail(`Unexpected request ${request.method()} ${url.pathname}`);
          },
        }));
        return context;
      };
      return browser;
    };
    const run = () => uploadWorkbook({ username: 'fixture', password: 'fixture' }, { entity, filename, expected_rows: 1 }, buffer, async evidence => {
      assert.deepEqual(evidence?.existingUploadIds, ['old-error']);
      marker++;
      if (failure === 'save') throw new Error('private database details');
    }, launch);
    const result = await run();
    assert.equal(result.state, 'UPLOADED', result.message); assert.equal(uploads, 1); assert.ok(aborted >= 2);
    assert.equal(listings, entity === 'driver' ? 2 : 1);
    assert.equal(logins, 1);
    if (entity === 'driver') {
      failure = 'forbidden';
      assert.match((await run()).message, /Recent uploads .*HTTP 403/);
      assert.equal(listings, 3);
      failure = 'save';
      const failed = await run();
      assert.match(failed.message, /saving the upload record/);
      assert.doesNotMatch(failed.message, /private/);
      assert.equal(marker, 2);
      assert.equal(uploads, 1);
      assert.equal(logins, 3);
    }
  }
});
