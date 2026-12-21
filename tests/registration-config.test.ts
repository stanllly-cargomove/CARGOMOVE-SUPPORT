import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';

process.env.SUPABASE_URL = 'https://database.example.test';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-key';
const { default: configuration } = await import('../server-handlers/registration/config.js');
const { default: registration } = await import('../api/registration.js');
const { signSession } = await import('../api/_runtime.js');
const response = () => ({ code: 200, body: null as any, headers: {} as Record<string, string>, setHeader(key: string, value: string) { this.headers[key] = value; }, status(code: number) { this.code = code; return this; }, json(body: any) { this.body = body; return this; } });

test('public registration configuration uses live active facilities and exposes only explicit fields', async () => {
  const original = globalThis.fetch;
  const seen: URL[] = [];
  globalThis.fetch = (async input => {
    const url = new URL(String(input)); seen.push(url);
    assert.equal(url.origin, 'https://database.example.test');
    assert.equal(url.searchParams.get('active'), 'eq.true');
    assert.ok(url.searchParams.get('select'));
    assert.ok(!url.searchParams.get('select')?.includes('*'));
    return new Response(JSON.stringify([{ id: url.pathname.endsWith('port_configs') ? 'live-port' : 'live-depot' }]), { status: 200 });
  }) as typeof fetch;
  try {
    const res = response(); await configuration({ method: 'GET' }, res);
    assert.equal(res.code, 200); assert.equal(res.body.ports[0].id, 'live-port'); assert.equal(res.body.depots[0].id, 'live-depot');
    assert.equal(seen.length, 2); assert.deepEqual(Object.keys(res.body), ['ports', 'depots']);
    assert.match(res.headers['Cache-Control'], /no-store/);
    globalThis.fetch = (async () => new Response(JSON.stringify({ message: 'database unavailable' }), { status: 400 })) as typeof fetch;
    const failed = response(); await configuration({ method: 'GET' }, failed);
    assert.equal(failed.code, 502); assert.equal(failed.body.ports, undefined);
    const post = response(); await configuration({ method: 'POST' }, post); assert.equal(post.code, 405);
  } finally { globalThis.fetch = original; }
});

test('registration dispatcher rejects unknown and inherited property names; production routes preserve APIs and deep links', async () => {
  for (const route of ['unknown', 'constructor', '__proto__', undefined]) {
    const res = response(); await registration({ query: { route } }, res); assert.equal(res.code, 404);
  }
  const config = JSON.parse(readFileSync(new URL('../vercel.json', import.meta.url), 'utf8'));
  assert.ok(config.rewrites.some((rule: any) => rule.source === '/api/registration-config' && rule.destination === '/api/registration?route=config'));
  assert.ok(config.rewrites.some((rule: any) => rule.source === '/api/registration-edit' && rule.destination === '/api/registration?route=edit'));
  assert.equal(config.rewrites.at(-1).destination, '/index.html');
  assert.match(config.rewrites.at(-1).source, /api/);
  assert.equal(config.redirects.length, 5);
});

test('registration edits are admin-only, preserve unrelated data, and require the submitted version to match at write time', async () => {
  const originalFetch = globalThis.fetch;
  const originalSecret = process.env.SESSION_SECRET;
  process.env.SESSION_SECRET = 'registration-edit-test';
  const updatedAt = '2026-10-25T01:00:00+00:00';
  const vehicle = { registration_number: 'OLD123', weight: '1234', bgk_weight: '5000', head: '2' };
  const submission = {
    id: 'test-submission', company_id: 'linked-company', registration_type: 'VEHICLE', status: 'PENDING', updated_at: updatedAt,
    data: { vehicle, consent: { notice_version: 'fixture' }, email_confirmation: { delivery_status: 'SENT' } },
  };
  const request = (type: string) => ({ method: 'PATCH', query: { route: 'edit' }, headers: {
    'x-cargomove-confirm': 'edit-registration',
    cookie: `cargomove_session=${signSession({ id: 'test', email: 'test@example.test', type, exp: Date.now() + 60000 })}`,
  }, body: { id: submission.id, updatedAt, rows: [{ ...vehicle, registration_number: 'NEW456', status: 'DONE' }] } });
  const writes: { query: URLSearchParams; update: any }[] = [];
  const combinedWrites: any[] = [];
  let race = false;
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    assert.equal(url.origin, 'https://database.example.test');
    if (url.pathname === '/rest/v1/rpc/edit_registration_cargomove_id') {
      const args = JSON.parse(String(init?.body));
      combinedWrites.push(args);
      return Response.json({ submission, company: { id: submission.company_id, haulier_id: args.p_cargomove_id } });
    }
    if (init?.method === 'PATCH') {
      const update = JSON.parse(String(init.body));
      writes.push({ query: url.searchParams, update });
      return Response.json(race ? [] : [{ ...submission, ...update }]);
    }
    return Response.json([submission]);
  };
  try {
    const denied = response(); await registration(request('CUSTOMER'), denied);
    assert.equal(denied.code, 401);
    const saved = response(); await registration(request('ADMIN'), saved);
    assert.equal(saved.code, 200);
    assert.equal(saved.body.status, 'PENDING');
    assert.equal(writes[0].query.get('updated_at'), `eq.${updatedAt}`);
    assert.equal(writes[0].query.get('status'), 'eq.PENDING');
    assert.deepEqual(writes[0].update, { data: { ...submission.data, vehicle: { ...vehicle, registration_number: 'NEW456' }, vehicles: [{ ...vehicle, registration_number: 'NEW456' }] } });
    const idEdit = request('ADMIN');
    const cargoMoveId = { companyId: submission.company_id, companyUpdatedAt: updatedAt, value: '  HAUL-2  ' };
    const withId = response(); await registration({ ...idEdit, body: { ...idEdit.body, cargoMoveId } }, withId);
    assert.equal(withId.code, 200);
    assert.equal(withId.body.company.haulier_id, 'HAUL-2');
    assert.equal(combinedWrites[0].p_company_updated_at, updatedAt);
    assert.equal(combinedWrites[0].p_data.vehicle.registration_number, 'NEW456');
    race = true;
    const conflict = response(); await registration(request('ADMIN'), conflict);
    assert.equal(conflict.code, 409);
    for (const status of ['DONE', 'REJECTED']) {
      submission.status = status;
      const closed = response(); await registration(request('ADMIN'), closed);
      assert.equal(closed.code, 409);
      assert.equal(closed.body.error, 'Only pending registrations can be edited.');
    }
    assert.equal(writes.length, 2);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalSecret === undefined) delete process.env.SESSION_SECRET;
    else process.env.SESSION_SECRET = originalSecret;
  }
});

test('a CargoMove ID edit atomically updates the linked company and pending registration', async () => {
  const db = new PGlite();
  try {
    await db.exec(`
      create role anon;
      create role authenticated;
      create role service_role;
      create table companies (id text primary key, updated_at timestamptz, company_type text, haulier_id text, forwarding_agent_id text);
      create table registration_submissions (id text primary key, updated_at timestamptz, status text, company_id text references companies,
        registration_type text, data jsonb, company_name text check (company_name <> 'invalid'), company_reg_no text, cargomove_upload jsonb);
      insert into companies values ('haul', '2026-12-22', 'Haulier', 'old-haul', null), ('forwarder', '2026-12-22', 'Transport', null, 'old-forwarder');
      insert into registration_submissions values
        ('pending', '2026-12-22', 'PENDING', 'haul', 'VEHICLE', '{}', 'Haulier', 'HAUL-1', null),
        ('company', '2026-12-22', 'PENDING', 'forwarder', 'COMPANY', '{}', 'Forwarder', 'FWD-1', null),
        ('closed', '2026-12-22', 'DONE', 'haul', 'VEHICLE', '{}', 'Haulier', 'HAUL-1', null);
    `);
    await db.exec(readFileSync(new URL('../supabase/migrations/20261222000000_edit_registration_cargomove_id.sql', import.meta.url), 'utf8'));
    const save = async (submissionId: string, companyId: string, value: string, name: string | null = null, companyVersion = '2026-12-22') => {
      const result = await db.query<{ saved: any }>('select edit_registration_cargomove_id($1,$2,$3,$4,$5,$6,$7,$8) as saved', [
        submissionId, '2026-12-22', companyId, companyVersion, value, { company: { short_name: 'Updated' } }, name, null,
      ]);
      return result.rows[0].saved;
    };
    assert.equal(await save('closed', 'haul', 'closed-haul'), null);
    assert.equal(await save('pending', 'forwarder', 'wrong-company'), null);
    assert.equal(await save('pending', 'haul', 'stale', null, '2026-12-21'), null);
    await assert.rejects(save('pending', 'haul', 'rolled-back', 'invalid'), /check constraint/);
    assert.equal((await db.query<{ haulier_id: string }>("select haulier_id from companies where id = 'haul'")).rows[0].haulier_id, 'old-haul');

    const haul = await save('pending', 'haul', 'new-haul');
    assert.equal(haul.submission.status, 'PENDING');
    assert.equal(haul.company.haulier_id, 'new-haul');
    assert.equal(haul.company.forwarding_agent_id, null);
    const forwarder = await save('company', 'forwarder', 'new-forwarder');
    assert.equal(forwarder.company.forwarding_agent_id, 'new-forwarder');
    assert.deepEqual(forwarder.submission.data.company, { short_name: 'Updated', forwarding_agent_id: 'new-forwarder' });
  } finally {
    await db.close();
  }
});
