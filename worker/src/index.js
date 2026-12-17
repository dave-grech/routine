// Shared log for the routine app. One Durable Object holds the family's records in SQLite.
// Each parent has their own key (only its SHA-256 is stored). ADMIN_KEY makes and revokes keys.
//
// GET  /me                       -> { parent, parents }
// PATCH /me {name}               -> rename yourself
// GET  /sync?since=SEQ           -> { seq, records, more }
// POST /sync {changes:[...]}     -> { seq, applied:[{id, seq}] }
//   change = { id, base, fields, data }: base is the seq this phone last saw for the record,
//   fields the keys it changed. If someone else wrote the record after base, only those
//   fields are applied on top of their version; otherwise the record is replaced.
// POST   /admin/parents {name}   -> { id, name, key }   (Bearer ADMIN_KEY)
// GET    /admin/parents          -> { parents }
// DELETE /admin/parents/:id      -> revoke

import { DurableObject } from 'cloudflare:workers';

const TYPES = new Set(['sleep', 'waking', 'feed', 'meal', 'routine', 'tag', 'settings', 'plan', 'note']);
const SERVER_FIELDS = new Set(['seq', 'createdBy', 'createdAt', 'updatedBy', 'updatedAt']);
const MAX_BODY = 512 * 1024;
const MAX_RECORD = 16 * 1024;
const MAX_CHANGES = 500;
const PAGE = 1000;

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers },
  });
}

async function sha256(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
}

function timingSafeEqual(a, b) {
  const x = new TextEncoder().encode(String(a));
  const y = new TextEncoder().encode(String(b));
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] || 0) ^ (y[i] || 0);
  return diff === 0;
}

function randomKey(bytes = 24) {
  const b = crypto.getRandomValues(new Uint8Array(bytes));
  return btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function cors(request, env) {
  const origin = request.headers.get('origin');
  const allowed = String(env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
  if (!origin || !allowed.includes(origin)) return {};
  return {
    'access-control-allow-origin': origin,
    'access-control-allow-methods': 'GET, POST, PATCH, DELETE, OPTIONS',
    'access-control-allow-headers': 'authorization, content-type',
    'access-control-max-age': '86400',
    vary: 'origin',
  };
}

async function readJson(request) {
  const len = Number(request.headers.get('content-length') || 0);
  if (len > MAX_BODY) throw new HttpError(413, 'too large');
  const text = await request.text();
  if (text.length > MAX_BODY) throw new HttpError(413, 'too large');
  try { return text ? JSON.parse(text) : {}; } catch { throw new HttpError(400, 'bad json'); }
}

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

export default {
  async fetch(request, env) {
    const headers = cors(request, env);
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers });
    try {
      const url = new URL(request.url);
      if (url.pathname === '/' || url.pathname === '/health') return json({ ok: true }, 200, headers);
      if (url.pathname.startsWith('/admin/')) {
        const auth = request.headers.get('authorization') || '';
        if (!env.ADMIN_KEY || !timingSafeEqual(auth, `Bearer ${env.ADMIN_KEY}`)) return json({ error: 'unauthorized' }, 401, headers);
      }
      const stub = env.FAMILY.get(env.FAMILY.idFromName('family'));
      const res = await stub.fetch(request);
      const out = new Response(res.body, res);
      for (const [k, v] of Object.entries(headers)) out.headers.set(k, v);
      return out;
    } catch (e) {
      const status = e instanceof HttpError ? e.status : 500;
      if (status === 500) console.error(e && e.stack || e);
      return json({ error: status === 500 ? 'server error' : e.message }, status, headers);
    }
  },
};

export class Family extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS records (id TEXT PRIMARY KEY, seq INTEGER NOT NULL, data TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS records_seq ON records(seq);
      CREATE TABLE IF NOT EXISTS parents (id TEXT PRIMARY KEY, name TEXT NOT NULL, key_hash TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL, revoked INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v INTEGER NOT NULL);
    `);
  }

  nextSeq() {
    const row = this.sql.exec(`INSERT INTO meta (k, v) VALUES ('seq', 1) ON CONFLICT(k) DO UPDATE SET v = v + 1 RETURNING v`).one();
    return row.v;
  }

  currentSeq() {
    const rows = this.sql.exec(`SELECT v FROM meta WHERE k = 'seq'`).toArray();
    return rows.length ? rows[0].v : 0;
  }

  parents() {
    return this.sql.exec(`SELECT id, name, revoked FROM parents ORDER BY created_at`).toArray()
      .map(p => ({ id: p.id, name: p.name, revoked: !!p.revoked }));
  }

  async whoami(request) {
    const auth = request.headers.get('authorization') || '';
    const m = /^Bearer (.+)$/.exec(auth);
    if (!m) throw new HttpError(401, 'unauthorized');
    const hash = await sha256(m[1].trim());
    const rows = this.sql.exec(`SELECT id, name FROM parents WHERE key_hash = ? AND revoked = 0`, hash).toArray();
    if (!rows.length) throw new HttpError(401, 'unauthorized');
    return rows[0];
  }

  async fetch(request) {
    try {
      return await this.route(request);
    } catch (e) {
      const status = e instanceof HttpError ? e.status : 500;
      if (status === 500) console.error(e && e.stack || e);
      return json({ error: status === 500 ? 'server error' : e.message }, status);
    }
  }

  async route(request) {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method;

    if (path === '/admin/parents' && method === 'POST') {
      const body = await readJson(request);
      const name = String(body.name || '').trim().slice(0, 40);
      if (!name) throw new HttpError(400, 'name required');
      const id = 'p_' + randomKey(6);
      const key = randomKey(24);
      this.sql.exec(`INSERT INTO parents (id, name, key_hash, created_at) VALUES (?, ?, ?, ?)`, id, name, await sha256(key), Date.now());
      return json({ id, name, key });
    }
    if (path === '/admin/parents' && method === 'GET') return json({ parents: this.parents() });
    const del = /^\/admin\/parents\/([\w-]+)$/.exec(path);
    if (del && method === 'DELETE') {
      this.sql.exec(`UPDATE parents SET revoked = 1 WHERE id = ?`, del[1]);
      return json({ ok: true });
    }
    if (path.startsWith('/admin/')) throw new HttpError(404, 'not found');

    const me = await this.whoami(request);

    if (path === '/me' && method === 'GET') {
      return json({ parent: me, parents: this.parents().filter(p => !p.revoked).map(({ id, name }) => ({ id, name })), seq: this.currentSeq() });
    }
    if (path === '/me' && method === 'PATCH') {
      const body = await readJson(request);
      const name = String(body.name || '').trim().slice(0, 40);
      if (!name) throw new HttpError(400, 'name required');
      this.sql.exec(`UPDATE parents SET name = ? WHERE id = ?`, name, me.id);
      return json({ parent: { id: me.id, name } });
    }

    if (path === '/sync' && method === 'GET') {
      const since = Math.max(0, Number(url.searchParams.get('since')) || 0);
      const rows = this.sql.exec(`SELECT seq, data FROM records WHERE seq > ? ORDER BY seq LIMIT ?`, since, PAGE + 1).toArray();
      const more = rows.length > PAGE;
      const page = rows.slice(0, PAGE);
      const records = page.map(r => Object.assign(JSON.parse(r.data), { seq: r.seq }));
      const seq = more ? page[page.length - 1].seq : Math.max(since, this.currentSeq());
      return json({ seq, records, more });
    }

    if (path === '/sync' && method === 'POST') {
      const body = await readJson(request);
      const changes = Array.isArray(body.changes) ? body.changes : null;
      if (!changes) throw new HttpError(400, 'changes required');
      if (changes.length > MAX_CHANGES) throw new HttpError(413, 'too many changes');
      const now = Date.now();
      const applied = [];
      const rejected = [];
      // Validate everything first, then write in one storage transaction.
      const valid = [];
      for (const c of changes) {
        const problem = this.check(c);
        if (problem) rejected.push({ id: c && c.id, error: problem });
        else valid.push(c);
      }
      this.ctx.storage.transactionSync(() => {
        for (const c of valid) {
          const incoming = {};
          for (const [k, v] of Object.entries(c.data)) if (!SERVER_FIELDS.has(k)) incoming[k] = v;
          const found = this.sql.exec(`SELECT seq, data FROM records WHERE id = ?`, c.id).toArray();
          let record;
          if (!found.length) {
            record = Object.assign(incoming, { createdBy: me.id, createdAt: now });
          } else {
            const prev = JSON.parse(found[0].data);
            const base = Number(c.base) || 0;
            if (base >= found[0].seq || !Array.isArray(c.fields)) {
              record = Object.assign(incoming, { createdBy: prev.createdBy, createdAt: prev.createdAt });
            } else {
              record = prev;
              for (const f of c.fields) {
                if (typeof f !== 'string' || SERVER_FIELDS.has(f) || f === 'id' || f === 'type') continue;
                if (Object.prototype.hasOwnProperty.call(incoming, f)) record[f] = incoming[f];
                else delete record[f];
              }
            }
          }
          record.id = c.id;
          record.type = found.length ? JSON.parse(found[0].data).type : incoming.type;
          record.updatedBy = me.id;
          record.updatedAt = now;
          const seq = this.nextSeq();
          this.sql.exec(`INSERT INTO records (id, seq, data) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET seq = excluded.seq, data = excluded.data`,
            c.id, seq, JSON.stringify(record));
          applied.push({ id: c.id, seq });
        }
      });
      return json({ seq: this.currentSeq(), applied, rejected });
    }

    throw new HttpError(404, 'not found');
  }

  check(c) {
    if (!c || typeof c !== 'object') return 'bad change';
    if (typeof c.id !== 'string' || !/^[\w:.-]{1,80}$/.test(c.id)) return 'bad id';
    if (!c.data || typeof c.data !== 'object' || Array.isArray(c.data)) return 'bad data';
    if (!TYPES.has(c.data.type)) return 'bad type';
    if (JSON.stringify(c.data).length > MAX_RECORD) return 'record too large';
    if (c.fields != null && (!Array.isArray(c.fields) || c.fields.length > 64)) return 'bad fields';
    return null;
  }
}
