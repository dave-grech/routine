// Starts `wrangler dev` on a spare port with fresh local storage, runs the API checks, stops it.
// Run from worker/: npm test
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';

const PORT = Number(process.env.TEST_PORT || 8798);
const BASE = `http://127.0.0.1:${PORT}`;
const ADMIN = 'local-admin-key-for-tests';
const ORIGIN = 'http://localhost:4390';
const persist = mkdtempSync(join(tmpdir(), 'routine-sync-'));

const dev = spawn('npx', ['wrangler', 'dev', '--port', String(PORT), '--ip', '127.0.0.1', '--persist-to', persist, '--show-interactive-dev-session=false'], {
  stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, CI: '1' },
});
let log = '';
dev.stdout.on('data', d => { log += d; });
dev.stderr.on('data', d => { log += d; });

async function waitReady() {
  for (let i = 0; i < 120; i++) {
    try { const r = await fetch(BASE + '/health'); if (r.ok) return; } catch {}
    await new Promise(r => setTimeout(r, 500));
  }
  throw new Error('wrangler dev did not start\n' + log);
}

const call = async (method, path, { key, body, origin } = {}) => {
  const headers = { 'content-type': 'application/json' };
  if (key) headers.authorization = `Bearer ${key}`;
  if (origin) headers.origin = origin;
  const r = await fetch(BASE + path, { method, headers, body: body ? JSON.stringify(body) : undefined });
  let data = null;
  try { data = await r.json(); } catch {}
  return { status: r.status, data, headers: r.headers };
};

let passed = 0;
async function test(name, fn) {
  try { await fn(); passed++; } catch (e) { console.error('FAIL', name); throw e; }
}

try {
  await waitReady();

  let a, b;
  await test('admin needs the admin key', async () => {
    assert.equal((await call('POST', '/admin/parents', { body: { name: 'X' } })).status, 401);
    assert.equal((await call('POST', '/admin/parents', { key: 'wrong', body: { name: 'X' } })).status, 401);
  });

  await test('admin creates two parents', async () => {
    const r1 = await call('POST', '/admin/parents', { key: ADMIN, body: { name: 'Parent A' } });
    const r2 = await call('POST', '/admin/parents', { key: ADMIN, body: { name: 'Parent B' } });
    assert.equal(r1.status, 200);
    assert.ok(r1.data.key.length >= 30);
    a = r1.data; b = r2.data;
  });

  await test('me needs a valid key', async () => {
    assert.equal((await call('GET', '/me')).status, 401);
    assert.equal((await call('GET', '/me', { key: 'nope' })).status, 401);
    const r = await call('GET', '/me', { key: a.key });
    assert.equal(r.data.parent.id, a.id);
    assert.deepEqual(r.data.parents.map(p => p.name), ['Parent A', 'Parent B']);
  });

  await test('CORS only for the allowed origin', async () => {
    const ok = await call('GET', '/me', { key: a.key, origin: ORIGIN });
    assert.equal(ok.headers.get('access-control-allow-origin'), ORIGIN);
    const bad = await call('GET', '/me', { key: a.key, origin: 'https://evil.example' });
    assert.equal(bad.headers.get('access-control-allow-origin'), null);
    const pre = await fetch(BASE + '/sync', { method: 'OPTIONS', headers: { origin: ORIGIN, 'access-control-request-method': 'POST' } });
    assert.equal(pre.status, 204);
    assert.match(pre.headers.get('access-control-allow-headers'), /authorization/);
  });

  let seqAfterCreate;
  await test('A logs a nap; B pulls it with server fields set', async () => {
    const data = { id: 'nap1', type: 'sleep', kind: 'nap', start: 1000, end: null, createdBy: 'forged', updatedBy: 'forged', seq: 999 };
    const r = await call('POST', '/sync', { key: a.key, body: { changes: [{ id: 'nap1', base: 0, fields: Object.keys(data), data }] } });
    assert.equal(r.status, 200);
    assert.equal(r.data.applied.length, 1);
    seqAfterCreate = r.data.applied[0].seq;
    const pull = await call('GET', '/sync?since=0', { key: b.key });
    const rec = pull.data.records.find(x => x.id === 'nap1');
    assert.equal(rec.createdBy, a.id);
    assert.equal(rec.updatedBy, a.id);
    assert.equal(rec.seq, seqAfterCreate);
    assert.equal(rec.start, 1000);
    assert.equal(pull.data.seq, seqAfterCreate);
  });

  await test('concurrent edits to different fields both survive', async () => {
    // A ends the nap, B (who also saw seq) adds how she fell asleep. B's base is now stale.
    const base = seqAfterCreate;
    const r1 = await call('POST', '/sync', { key: a.key, body: { changes: [{ id: 'nap1', base, fields: ['end'], data: { id: 'nap1', type: 'sleep', kind: 'nap', start: 1000, end: 5000 } }] } });
    assert.equal(r1.status, 200);
    const r2 = await call('POST', '/sync', { key: b.key, body: { changes: [{ id: 'nap1', base, fields: ['fell'], data: { id: 'nap1', type: 'sleep', kind: 'nap', start: 1000, end: null, fell: 'fed' } }] } });
    assert.equal(r2.status, 200);
    const pull = await call('GET', '/sync?since=' + base, { key: a.key });
    const rec = pull.data.records.find(x => x.id === 'nap1');
    assert.equal(rec.end, 5000, "A's end kept");
    assert.equal(rec.fell, 'fed', "B's fell applied");
    assert.equal(rec.createdBy, a.id);
    assert.equal(rec.updatedBy, b.id);
  });

  await test('a listed field missing from data is deleted, others kept', async () => {
    const pull = await call('GET', '/sync?since=0', { key: a.key });
    const rec = pull.data.records.find(x => x.id === 'nap1');
    const r = await call('POST', '/sync', { key: a.key, body: { changes: [{ id: 'nap1', base: rec.seq, fields: ['fell'], data: { id: 'nap1', type: 'sleep', kind: 'nap', start: 1000, end: 5000 } }] } });
    assert.equal(r.status, 200);
    const again = (await call('GET', '/sync?since=' + rec.seq, { key: a.key })).data.records.find(x => x.id === 'nap1');
    assert.equal(again.fell, undefined);
    assert.equal(again.end, 5000);
  });

  await test('stale base deleting a field removes only that field', async () => {
    const cur = (await call('GET', '/sync?since=0', { key: a.key })).data.records.find(x => x.id === 'nap1');
    await call('POST', '/sync', { key: a.key, body: { changes: [{ id: 'nap1', base: cur.seq, fields: ['note', 'fell'], data: { ...cur, note: 'hi', fell: 'cot' } }] } });
    const r = await call('POST', '/sync', { key: b.key, body: { changes: [{ id: 'nap1', base: cur.seq, fields: ['note'], data: { id: 'nap1', type: 'sleep' } }] } });
    assert.equal(r.status, 200);
    const now = (await call('GET', '/sync?since=0', { key: a.key })).data.records.find(x => x.id === 'nap1');
    assert.equal(now.note, undefined);
    assert.equal(now.fell, 'cot');
  });

  await test('type cannot change and bad changes are rejected, good ones applied', async () => {
    const r = await call('POST', '/sync', { key: a.key, body: { changes: [
      { id: 'nap1', base: 0, fields: ['type'], data: { id: 'nap1', type: 'feed' } },
      { id: 'bad id!', base: 0, fields: [], data: { type: 'sleep' } },
      { id: 'x1', base: 0, fields: [], data: { type: 'virus' } },
      { id: 'big', base: 0, fields: [], data: { type: 'note', text: 'x'.repeat(20000) } },
      { id: 'f1', base: 0, fields: ['start'], data: { id: 'f1', type: 'feed', start: 2000 } },
    ] } });
    assert.equal(r.status, 200);
    assert.deepEqual(r.data.rejected.map(x => x.error), ['bad id', 'bad type', 'record too large']);
    assert.deepEqual(r.data.applied.map(x => x.id), ['nap1', 'f1']);
    const rec = (await call('GET', '/sync?since=0', { key: a.key })).data.records.find(x => x.id === 'nap1');
    assert.equal(rec.type, 'sleep');
  });

  await test('since returns only newer records; seq never goes backwards', async () => {
    const all = await call('GET', '/sync?since=0', { key: a.key });
    const top = all.data.seq;
    const none = await call('GET', '/sync?since=' + top, { key: a.key });
    assert.equal(none.data.records.length, 0);
    assert.equal(none.data.seq, top);
    // a phone ahead of the server (the server was reset) is told so and gets everything again
    const future = await call('GET', '/sync?since=' + (top + 50), { key: a.key });
    assert.equal(future.data.reset, true);
    assert.equal(future.data.seq, top);
    assert.ok(future.data.records.some(r => r.id === 'nap1'));
  });

  await test('a change sent twice (lost reply) is acknowledged, not applied again', async () => {
    const data = { id: 'nap2', type: 'sleep', kind: 'nap', start: 7000, end: null };
    const first = await call('POST', '/sync', { key: a.key, body: { changes: [{ id: 'nap2', cid: 'c-1', fields: Object.keys(data), data }] } });
    await call('POST', '/sync', { key: b.key, body: { changes: [{ id: 'nap2', cid: 'c-2', fields: ['end', 'fell'], data: { id: 'nap2', type: 'sleep', end: 9000, fell: 'cot' } }] } });
    const again = await call('POST', '/sync', { key: a.key, body: { changes: [{ id: 'nap2', cid: 'c-1', fields: Object.keys(data), data }] } });
    assert.equal(again.data.applied[0].again, true);
    assert.equal(again.data.applied[0].cid, 'c-1');
    assert.ok(again.data.applied[0].seq > first.data.applied[0].seq);
    const rec = (await call('GET', '/sync?since=0', { key: a.key })).data.records.find(x => x.id === 'nap2');
    assert.equal(rec.end, 9000, "B's end is not undone");
    assert.equal(rec.fell, 'cot');
  });

  await test('fields a change does not list are never overwritten', async () => {
    await call('POST', '/sync', { key: a.key, body: { changes: [{ id: 'tag:2026-12-17', cid: 't1', fields: ['day', 't_sick'], data: { type: 'tag', day: '2026-12-17', t_sick: true } }] } });
    await call('POST', '/sync', { key: b.key, body: { changes: [{ id: 'tag:2026-12-17', cid: 't2', fields: ['day', 'note'], data: { type: 'tag', day: '2026-12-17', note: 'grumpy', t_sick: false } }] } });
    const rec = (await call('GET', '/sync?since=0', { key: a.key })).data.records.find(x => x.id === 'tag:2026-12-17');
    assert.equal(rec.t_sick, true);
    assert.equal(rec.note, 'grumpy');
  });

  await test('paging with more', async () => {
    const changes = Array.from({ length: 500 }, (_, i) => ({ id: 'm' + i, base: 0, fields: ['start'], data: { id: 'm' + i, type: 'meal', start: i } }));
    await call('POST', '/sync', { key: a.key, body: { changes } });
    await call('POST', '/sync', { key: a.key, body: { changes: changes.map(c => ({ ...c, id: c.id + 'b', data: { ...c.data, id: c.id + 'b' } })) } });
    const p1 = await call('GET', '/sync?since=0', { key: b.key });
    assert.equal(p1.data.more, true);
    assert.equal(p1.data.records.length, 1000);
    const p2 = await call('GET', '/sync?since=' + p1.data.seq, { key: b.key });
    assert.equal(p2.data.more, false);
    const ids = new Set([...p1.data.records, ...p2.data.records].map(r => r.id));
    assert.ok(ids.has('m0') && ids.has('m499b') && ids.has('nap1'));
  });

  await test('too many changes in one call is refused', async () => {
    const changes = Array.from({ length: 501 }, (_, i) => ({ id: 'z' + i, base: 0, fields: [], data: { type: 'meal' } }));
    assert.equal((await call('POST', '/sync', { key: a.key, body: { changes } })).status, 413);
  });

  await test('rename yourself', async () => {
    const r = await call('PATCH', '/me', { key: b.key, body: { name: '  Mum  ' } });
    assert.equal(r.data.parent.name, 'Mum');
    const me = await call('GET', '/me', { key: a.key });
    assert.deepEqual(me.data.parents.map(p => p.name), ['Parent A', 'Mum']);
  });

  await test('revoked key stops working', async () => {
    const c = (await call('POST', '/admin/parents', { key: ADMIN, body: { name: 'Temp' } })).data;
    assert.equal((await call('GET', '/me', { key: c.key })).status, 200);
    await call('DELETE', '/admin/parents/' + c.id, { key: ADMIN });
    assert.equal((await call('GET', '/me', { key: c.key })).status, 401);
    const me = await call('GET', '/me', { key: a.key });
    assert.ok(!me.data.parents.some(p => p.name === 'Temp'));
  });

  await test('revoking an unknown id is a 404', async () => {
    assert.equal((await call('DELETE', '/admin/parents/p_nope', { key: ADMIN })).status, 404);
  });

  await test('bad json is a 400, unknown path a 404', async () => {
    const r = await fetch(BASE + '/sync', { method: 'POST', headers: { authorization: `Bearer ${a.key}`, 'content-type': 'application/json' }, body: '{nope' });
    assert.equal(r.status, 400);
    assert.equal((await call('GET', '/nope', { key: a.key })).status, 404);
  });

  await test('writes stop once the log passes the size limit', async () => {
    const pad = 'x'.repeat(15000);
    let status = 200;
    for (let i = 0; i < 20 && status === 200; i++) {
      const changes = Array.from({ length: 30 }, (_, j) => ({ id: `big${i}-${j}`, cid: `b${i}-${j}`, fields: ['text'], data: { type: 'note', text: pad } }));
      status = (await call('POST', '/sync', { key: a.key, body: { changes } })).status;
    }
    assert.equal(status, 507);
    assert.equal((await call('GET', '/sync?since=0', { key: b.key })).status, 200, 'reading still works');
  });

  console.log(`worker: ${passed} tests passed`);
} finally {
  dev.kill('SIGTERM');
  rmSync(persist, { recursive: true, force: true });
}
