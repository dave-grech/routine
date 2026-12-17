/* Our day: two-parent day plan and sleep diary. Vanilla JS, no build.
 * Data: every entry is a record {id, type, ...}. Records live in localStorage and sync to the
 * Worker (worker/src/index.js), which merges concurrent edits field by field.
 */
(() => {
  'use strict';

  const E = window.Engine;
  const MIN = E.MIN;
  const HOUR = E.HOUR;
  const KEYS = { auth: 'routine.auth.v1', store: 'routine.store.v1', ui: 'routine.ui.v1' };
  const VERSION = (/[?&]v=([\w.-]+)/.exec((document.querySelector('script[src*="app.js"]') || {}).src || '') || [])[1] || 'dev';

  const FELL = [['fed', 'Fed'], ['held', 'Rocked or held'], ['cot', 'In cot awake'], ['moving', 'Pram or car'], ['other', 'Other']];
  const HELPED = [['breastL', 'Breast L'], ['breastR', 'Breast R'], ['cuddle', 'Cuddle or rock'], ['water', 'Water'], ['alone', 'Settled alone'], ['other', 'Other']];
  const FEEDS = [['breastL', 'Breast L'], ['breastR', 'Breast R'], ['breast', 'Both sides'], ['cup', 'Cup of milk'], ['other', 'Other']];
  const MEALS = [['breakfast', 'Breakfast'], ['lunch', 'Lunch'], ['dinner', 'Dinner'], ['snack', 'Snack']];
  const TAGS = [['sick', 'Sick'], ['teething', 'Teething'], ['vaccine', 'Vaccination'], ['travel', 'Travel'], ['other', 'Something else']];
  const TAG_MARK = { sick: 'S', teething: 'T', vaccine: 'V', travel: 'Tr', other: '•' };
  const DEFAULT_STEPS = ['Milk feed, outside the bedroom', 'Bath or wash', 'Teeth', 'Pyjamas and sleeping bag', 'Book', 'Song, lights down', 'Into the cot awake'];
  const label = (list, v) => (list.find(x => x[0] === v) || [null, v || ''])[1];
  const fellPhrase = v => ({ fed: 'fed to sleep', held: 'rocked or held to sleep', cot: 'fell asleep in the cot', moving: 'in the pram or car', other: 'other way' }[v] || '');

  const $ = (s, el = document) => el.querySelector(s);
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  // ---------- storage ----------
  function load(k, d) { try { const v = JSON.parse(localStorage.getItem(k)); return v == null ? d : v; } catch { return d; } }
  function saveKey(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); return true; } catch { return false; } }

  function b64urlDecode(s) {
    s = s.replace(/-/g, '+').replace(/_/g, '/');
    while (s.length % 4) s += '=';
    const bin = atob(s);
    return new TextDecoder().decode(Uint8Array.from(bin, c => c.charCodeAt(0)));
  }
  // The only servers this app talks to. A join link naming any other server is ignored.
  const WORKERS = ['https://routine-sync.cool-sun-2aed.workers.dev'];
  const LOCAL = /^(localhost|127\.0\.0\.1)$/.test(location.hostname);
  const allowedWorker = u => WORKERS.includes(u) || (LOCAL && /^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(u));
  // Chat apps change links on the way: '#' becomes %23, the link gets wrapped in a redirect
  // (fully %-encoded), or broken over lines. Try the text as it is, without line breaks, and
  // decoded, and say which way it failed.
  function inspectJoin(text) {
    const raw = String(text || '').replace(/[\u200B-\u200D\u2060\uFEFF]/g, '');
    const tries = [];
    for (let t of [raw, raw.replace(/\s+/g, '')]) {
      for (let i = 0; i < 3; i++) {
        tries.push(t);
        let d;
        try { d = decodeURIComponent(t); } catch { break; }
        if (d === t) break;
        t = d;
      }
    }
    let seen = false, other = false;
    for (const t of tries) {
      const re = /join=([\w-]+)/g;
      let m;
      while ((m = re.exec(t))) {
        seen = true;
        try {
          const o = JSON.parse(b64urlDecode(m[1]));
          const u = typeof o.u === 'string' ? o.u.replace(/\/+$/, '') : '';
          if (typeof o.k !== 'string' || !o.k) continue;
          if (allowedWorker(u)) return { link: { u, k: o.k, token: m[1] } };
          other = true;
        } catch {}
      }
    }
    return { why: other ? 'other' : seen ? 'damaged' : 'none' };
  }
  const parseJoin = text => inspectJoin(text).link || null;
  const readJoin = () => parseJoin(location.hash);

  // Save a login. Same server, new key: keep the log and anything not sent yet, but forget who
  // this phone was. Another server: start a fresh log, unless entries are still waiting to send.
  function signIn(link) {
    const prev = load(KEYS.auth, null);
    const saved = load(KEYS.store, null);
    const waiting = saved && saved.outbox && Object.keys(saved.outbox).length;
    if (prev && prev.u !== link.u && waiting) return false;
    if (!prev || prev.u !== link.u) localStorage.removeItem(KEYS.store);
    else if (prev.k !== link.k && saved) {
      delete saved.me; delete saved.meAt; saved.parents = []; saved.seenSeq = 0;
      saveKey(KEYS.store, saved);
    }
    saveKey(KEYS.auth, { u: link.u, k: link.k, old: prev && prev.u === link.u ? (prev.old || []).filter(k => k !== link.k) : [] });
    return true;
  }
  // The join link stays in the address bar on purpose: an iPhone Home Screen app gets its own
  // storage, and the link is how it signs in after "Add to Home Screen". A key replaced by a
  // pasted link is remembered as old, so the icon's saved address cannot bring it back.
  let auth = load(KEYS.auth, null);
  {
    const link = readJoin();
    if (link && !(auth && auth.u === link.u && (auth.k === link.k || (auth.old || []).includes(link.k)))) {
      if (signIn(link)) auth = load(KEYS.auth, null);
    }
  }

  const store = Object.assign({ records: {}, seq: 0, outbox: {}, me: null, parents: [], seenSeq: 0 }, load(KEYS.store, {}));
  // Each record's outbox holds its changes in order: {cid, fields, data?}. data is set when a
  // change is first sent and never changes after, so a resend is the same change and the server
  // can recognise it by cid.
  for (const id of Object.keys(store.outbox)) {
    const o = store.outbox[id];
    if (!o || !Array.isArray(o.changes)) store.outbox[id] = { changes: [{ cid: uid(), fields: (o && o.fields) || [] }] };
  }
  let storageFull = false;
  function persist() { storageFull = !saveKey(KEYS.store, store); }

  const ui = Object.assign({ tab: 'today', dismissed: {} }, load(KEYS.ui, {}));
  ui.open = null;      // id of the entry whose editor is open
  ui.panel = null;     // dock panel: {kind, id?}
  ui.tip = {};         // chart -> selected bar index
  ui.confirm = null;   // two-tap confirmations
  function persistUi() { saveKey(KEYS.ui, { tab: ui.tab, dismissed: ui.dismissed }); }

  // ---------- records ----------
  function uid() {
    if (crypto.randomUUID) return crypto.randomUUID();
    return 'id' + Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
  }
  function all(type) {
    const out = [];
    for (const id in store.records) {
      const r = store.records[id];
      if (r && r.type === type && !r.deleted) out.push(r);
    }
    return out;
  }
  function get(id) { const r = store.records[id]; return r && !r.deleted ? r : null; }
  const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
  function put(rec, fields) {
    store.records[rec.id] = rec;
    const o = store.outbox[rec.id] || (store.outbox[rec.id] = { changes: [] });
    let c = o.changes[o.changes.length - 1];
    if (!c || c.data) { c = { cid: uid(), fields: [] }; o.changes.push(c); }
    for (const f of fields) if (f !== 'id' && f !== 'seq' && !c.fields.includes(f)) c.fields.push(f);
    persist();
    render(true);
    syncSoon();
  }
  function pendingFields(id) {
    const o = store.outbox[id];
    return o ? [...new Set(o.changes.flatMap(c => c.fields))] : [];
  }
  // Their version of a record, with our fields that have not reached the server yet on top.
  function overlay(theirs, mine, fields) {
    const merged = Object.assign({}, theirs);
    for (const f of fields) { if (hasOwn(mine, f)) merged[f] = mine[f]; else delete merged[f]; }
    return merged;
  }
  function create(type, data, id) {
    const rec = Object.assign({ id: id || uid(), type }, data);
    put(rec, Object.keys(rec));
    return rec;
  }
  function update(id, patch) {
    const prev = store.records[id];
    if (!prev) return null;
    const rec = Object.assign({}, prev, patch);
    for (const k of Object.keys(patch)) if (patch[k] === undefined) delete rec[k];
    put(rec, Object.keys(patch));
    return rec;
  }
  function remove(id, what) {
    update(id, { deleted: true });
    if (ui.open === id) ui.open = null;
    toast(`${what || 'Entry'} deleted`, 'Undo', () => update(id, { deleted: false }));
  }

  // ---------- settings ----------
  const settingsRec = () => get('settings');
  const S = () => E.settingsOf(settingsRec() || {});
  function setSetting(patch) {
    if (store.records.settings) update('settings', Object.assign({ deleted: false }, patch));
    else create('settings', patch, 'settings');
  }
  const babyName = () => String((settingsRec() || {}).babyName || '').trim();
  const routineSteps = () => {
    const s = (settingsRec() || {}).routineSteps;
    return Array.isArray(s) && s.length ? s : DEFAULT_STEPS;
  };

  // ---------- people ----------
  const meId = () => (store.me && store.me.id) || null;
  function who(id, { you = 'You' } = {}) {
    if (!id) return '';
    if (id === meId()) return you;
    const p = store.parents.find(x => x.id === id);
    return p ? p.name : 'Someone';
  }
  const otherParents = () => store.parents.filter(p => p.id !== meId());

  // ---------- time ----------
  const fmtT = ms => new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  const hm = ms => { const d = new Date(ms); return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0'); };
  function fmtDur(ms) {
    const m = Math.max(0, Math.round(ms / MIN));
    if (m < 60) return m + '\u00a0min';
    const h = Math.floor(m / 60), r = m % 60;
    return r ? `${h}\u00a0h\u00a0${String(r).padStart(2, '0')}` : `${h}\u00a0h`;
  }
  function onDate(base, value, offset = 0) {
    const d = new Date(base);
    const [h, m] = String(value).split(':').map(Number);
    return new Date(d.getFullYear(), d.getMonth(), d.getDate() + offset, h || 0, m || 0).getTime();
  }
  const fmtDay = ms => new Date(ms).toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' });
  const fmtDayShort = ms => new Date(ms).toLocaleDateString([], { day: 'numeric', month: 'short' });
  const keyToMs = key => { const [y, m, d] = key.split('-').map(Number); return new Date(y, m - 1, d, 12).getTime(); };

  // ---------- derived state ----------
  function sleeps() { return all('sleep').filter(s => s.start != null).sort((a, b) => a.start - b.start); }
  function openSleep() { const open = sleeps().filter(s => s.end == null); return open[open.length - 1] || null; }
  function nightWakings(night) {
    const end = night.end == null ? Infinity : night.end;
    return all('waking').filter(w => w.start >= night.start - MIN && w.start <= end).sort((a, b) => a.start - b.start);
  }
  function openWaking(night) { const ws = nightWakings(night).filter(w => w.end == null); return ws[ws.length - 1] || null; }
  function currentDay(now) {
    const nights = all('sleep').filter(s => s.kind === 'night' && s.end != null && s.end <= now + MIN).sort((a, b) => b.end - a.end);
    const n = nights[0];
    if (!n || now - n.end > 20 * HOUR) return null;
    return { wake: n.end, key: E.dayKey(n.end), night: n };
  }
  function dayNaps(day) {
    const tonight = all('sleep').filter(s => s.kind === 'night' && s.start > day.wake).sort((a, b) => a.start - b.start)[0];
    const until = tonight ? tonight.start : Infinity;
    return all('sleep').filter(s => s.kind !== 'night' && s.start >= day.wake - 5 * MIN && s.start < until).sort((a, b) => a.start - b.start);
  }
  function stateNow(now) {
    const o = openSleep();
    if (o && o.kind === 'night') {
      const w = openWaking(o);
      return { mode: w ? 'night-awake' : 'night', sleep: o, waking: w };
    }
    const day = currentDay(now);
    if (o) return { mode: 'nap', sleep: o, day };
    if (day) return { mode: 'day', day };
    return { mode: 'no-day' };
  }
  function planFor(day, now) {
    const naps = dayNaps(day).map(s => ({ id: s.id, start: s.start, end: s.end == null ? null : s.end }));
    return E.planDay({ settings: S(), wake: day.wake, naps, now });
  }
  function ensureSnapshot(day) {
    const id = 'plan:' + day.key;
    const p = E.planDay({ settings: S(), wake: day.wake, naps: [], now: day.wake });
    const data = { day: day.key, wake: day.wake, naps: p.naps.filter(n => n.status !== 'skipped').map(n => ({ start: n.start, end: n.end })), bed: p.bed.at };
    const prev = store.records[id];
    if (!prev) create('plan', data, id);
    else if (prev.deleted || prev.wake !== day.wake) update(id, Object.assign({ deleted: false }, data));
  }
  // Day-note tags are one field each (t_sick: true), so two phones toggling different tags merge.
  const recTags = r => r ? TAGS.map(x => x[0]).filter(k => r['t_' + k]) : [];
  function tagsFor(key) { return recTags(get('tag:' + key)); }
  // Step taps only write their own step, so the routine's start is the explicit start or the first step.
  function routineStart(r) {
    if (!r) return null;
    const ts = Object.keys(r).filter(k => /^s\d+$/.test(k) && typeof r[k] === 'number').map(k => r[k]);
    if (typeof r.start === 'number') ts.push(r.start);
    return ts.length ? Math.min(...ts) : null;
  }
  function lastFeed(now) {
    const feeds = all('feed').filter(f => f.start <= now).map(f => ({ at: f.start, what: label(FEEDS, f.kind), by: f.by || f.createdBy }));
    const ws = all('waking').filter(w => Array.isArray(w.helped) && w.helped.some(h => /^breast/.test(h)) && w.start <= now)
      .map(w => ({ at: w.end || w.start, what: w.helped.filter(h => /^breast/.test(h)).map(h => label(HELPED, h)).join(', '), by: w.by || w.createdBy }));
    return [...feeds, ...ws].sort((a, b) => b.at - a.at)[0] || null;
  }
  function duplicates() {
    const out = [];
    const ss = sleeps();
    for (let i = 1; i < ss.length; i++) {
      const a = ss[i - 1], b = ss[i];
      if (Math.abs(b.start - a.start) < 10 * MIN && b.start < (a.end == null ? Infinity : a.end)) out.push([a, b]);
    }
    const ws = all('waking').sort((a, b) => a.start - b.start);
    for (let i = 1; i < ws.length; i++) {
      const a = ws[i - 1], b = ws[i];
      if (Math.abs(b.start - a.start) < 5 * MIN) out.push([a, b]);
    }
    return out;
  }

  // ---------- sync ----------
  let syncState = 'idle';
  let syncing = false, again = false, syncTimer = null, lastSynced = 0;
  class ApiError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
  async function api(method, path, body) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 15000);
    try {
      const res = await fetch(auth.u + path, {
        method, signal: ctrl.signal, cache: 'no-store',
        headers: Object.assign({ authorization: 'Bearer ' + auth.k }, body ? { 'content-type': 'application/json' } : {}),
        body: body ? JSON.stringify(body) : undefined,
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) throw new ApiError(res.status, (data && data.error) || res.statusText);
      return data;
    } finally { clearTimeout(timer); }
  }
  function setSync(s) { syncState = s; paintSync(); }
  let syncQueued = false;
  function syncSoon(delay = 400) {
    clearTimeout(syncTimer);
    syncQueued = true;
    syncTimer = setTimeout(() => { syncQueued = false; sync(); }, delay);
  }
  function applyRemote(rec) {
    const pend = pendingFields(rec.id);
    store.records[rec.id] = pend.length ? overlay(rec, store.records[rec.id] || {}, pend) : rec;
  }
  const SERVER_KEYS = ['id', 'seq', 'createdBy', 'createdAt', 'updatedBy', 'updatedAt'];
  async function sync() {
    if (!auth) return;
    if (syncing) { again = true; return; }
    syncing = true;
    setSync('syncing');
    try {
      if (!store.me || Date.now() - (store.meAt || 0) > 10 * MIN) {
        const me = await api('GET', '/me');
        store.me = me.parent;
        store.parents = me.parents;
        store.meAt = Date.now();
      }
      const batch = [];
      outer: for (const id of Object.keys(store.outbox)) {
        for (const c of store.outbox[id].changes) {
          if (batch.length >= 400) break outer;
          if (!c.data) {
            const r = store.records[id] || {};
            const data = { id, type: r.type };
            for (const f of c.fields) if (hasOwn(r, f) && r[f] !== undefined) data[f] = r[f];
            c.data = data;
          }
          batch.push({ id, cid: c.cid, fields: c.fields, data: c.data });
        }
      }
      if (batch.length) {
        persist(); // the frozen changes are saved before they leave the phone
        const r = await api('POST', '/sync', { changes: batch });
        for (const x of r.rejected || []) console.warn('rejected', x);
        const done = new Set([...r.applied, ...(r.rejected || [])].map(a => a.cid));
        for (const id of Object.keys(store.outbox)) {
          const o = store.outbox[id];
          o.changes = o.changes.filter(c => !done.has(c.cid));
          if (!o.changes.length) delete store.outbox[id];
        }
        persist();
      }
      let more = true, pages = 0, reset = false;
      const seen = new Set();
      while (more && pages++ < 50) {
        const r = await api('GET', '/sync?since=' + store.seq);
        if (r.reset) reset = true;
        for (const rec of r.records) { applyRemote(rec); seen.add(rec.id); }
        store.seq = r.seq;
        more = r.more;
      }
      if (reset) {
        // The server lost its log (it is ahead of us no more): send ours again.
        for (const id of Object.keys(store.records)) {
          if (seen.has(id) || store.outbox[id]) continue;
          store.outbox[id] = { changes: [{ cid: uid(), fields: Object.keys(store.records[id]).filter(k => !SERVER_KEYS.includes(k)) }] };
        }
      }
      if (!store.seenSeq) store.seenSeq = store.seq;
      lastSynced = Date.now();
      persist();
      setSync(Object.keys(store.outbox).length ? 'syncing' : 'ok');
      if (Object.keys(store.outbox).length) again = true;
    } catch (e) {
      setSync(e && e.status === 401 ? 'auth' : e && e.status === 507 ? 'full' : 'offline');
    } finally {
      syncing = false;
      render();
      if (again) { again = false; syncSoon(1000); }
    }
  }
  function paintSync() {
    const el = $('#sync');
    if (!el) return;
    const pending = Object.keys(store.outbox).length;
    el.dataset.state = syncState;
    const text = {
      idle: '', syncing: 'Saving', ok: 'Up to date',
      offline: pending ? `Offline, ${pending} to send` : 'Offline',
      auth: 'Signed out', full: 'Server storage full',
    }[syncState] || '';
    $('#sync-text').textContent = storageFull ? 'Phone storage full' : text;
    el.title = lastSynced ? 'Last synced ' + fmtT(lastSynced) : '';
  }

  // ---------- rendering ----------
  const main = $('#main');
  const dock = $('#dock');
  const dockIn = $('#dock-in');
  let pending = false;
  // A change or focusout fires while the next tap is still going on. Rebuilding the page then
  // would remove the button being tapped, so wait for that click (or a moment) first.
  let inBlur = false, afterTap = false, afterTapTimer = null;
  const markBlur = e => {
    if (e.type === 'change' && e.target && e.target.type === 'checkbox') return;
    inBlur = true;
    setTimeout(() => { inBlur = false; }, 0);
  };
  document.addEventListener('change', markBlur, true);
  document.addEventListener('focusout', markBlur, true);
  function renderAfterTap() {
    if (afterTap) return;
    afterTap = true;
    const go = () => {
      if (!afterTap) return;
      afterTap = false;
      clearTimeout(afterTapTimer);
      document.removeEventListener('click', go, true);
      setTimeout(() => render(), 0);
    };
    document.addEventListener('click', go, true);
    afterTapTimer = setTimeout(go, 700);
  }
  function busy() {
    const a = document.activeElement;
    return a && (a.tagName === 'INPUT' || a.tagName === 'TEXTAREA' || a.tagName === 'SELECT') && a.type !== 'checkbox' && (main.contains(a) || dock.contains(a));
  }
  function render(force) {
    if (inBlur) { renderAfterTap(); return; }
    if (!force && busy()) { pending = true; return; }
    pending = false;
    const now = Date.now();
    paintSync();
    if (!auth) { renderJoin(); return; }
    const st = stateNow(now);
    if (ui.panel) {
      // A follow-up panel left open does not outlive its moment, or cover the night buttons.
      const isNight = st.mode === 'night' || st.mode === 'night-awake';
      if (now - (ui.panel.opened || 0) > 15 * MIN || (ui.panel.kind !== 'asleep' && !!ui.panel.night !== isNight)) ui.panel = null;
    }
    const night = ui.tab === 'today' && (st.mode === 'night' || st.mode === 'night-awake');
    document.body.classList.toggle('night', night);
    const dark = matchMedia('(prefers-color-scheme: dark)').matches;
    $('#theme-color').setAttribute('content', night ? '#110d0a' : dark ? '#1f1b17' : '#f8f5ee');
    const name = babyName();
    const title = name ? `${name}'s day` : 'Our day';
    $('#title').textContent = title;
    document.title = title;
    $('#date').textContent = new Date(now).toLocaleDateString([], { weekday: 'long', day: 'numeric', month: 'long' });
    const tabs = $('#tabs');
    tabs.hidden = false;
    for (const b of tabs.querySelectorAll('button')) {
      if (b.dataset.tab === ui.tab) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current');
    }
    const keep = keepFocus();
    if (ui.tab === 'trends') { main.innerHTML = trendsView(now); setDock(null); }
    else if (ui.tab === 'settings') { main.innerHTML = settingsView(); setDock(null); }
    else {
      const v = todayView(st, now);
      main.innerHTML = v.main;
      setDock(v.dock);
    }
    keep();
  }
  function keepFocus() {
    const a = document.activeElement;
    const key = a && a.type !== 'time' && a.dataset && (a.dataset.focus || null);
    return () => { if (key) { const el = document.querySelector(`[data-focus="${key}"]`); if (el) el.focus({ preventScroll: true }); } };
  }
  function setDock(html) {
    if (!html) { dock.hidden = true; $('#dock-space').hidden = true; return; }
    dock.hidden = false;
    $('#dock-space').hidden = false;
    dockIn.innerHTML = html;
    requestAnimationFrame(() => { $('#dock-space').style.height = dock.offsetHeight + 16 + 'px'; });
  }

  function renderJoin() {
    $('#tabs').hidden = true;
    setDock(null);
    main.innerHTML = `<section class="hero-msg">
      <h2>Open your invite link</h2>
      <p>This app is private to the two of you. Each of you has your own link that signs this phone in. Open yours on this phone, then use Share, Add to Home Screen.</p>
      ${pasteLinkHtml()}
    </section>`;
  }
  function pasteLinkHtml() {
    return `<div class="pair" style="margin-top:.75rem"><input type="url" id="new-link" data-focus="new-link" autocomplete="off" placeholder="Or paste your link here" aria-label="Your invite link"><button class="btn small" type="button" data-act="paste-link">Use it</button></div>`;
  }

  // ---------- today ----------
  function todayView(st, now) {
    if (!store.me && syncState !== 'ok' && !Object.keys(store.records).length) {
      return { main: `<section class="hero-msg"><h2>${syncState === 'auth' ? 'This link no longer works' : 'Connecting'}</h2><p>${syncState === 'auth' ? 'Ask for a new invite link, then paste it here.' : syncState === 'offline' ? 'No connection yet. It will catch up when you are online.' : 'Fetching your log.'}</p>${syncState === 'auth' ? pasteLinkHtml() : ''}</section>`, dock: null };
    }
    if (st.mode === 'night' || st.mode === 'night-awake') return nightView(st, now);
    if (st.mode === 'no-day' || !st.day) return noDayView(st, now);
    return dayView(st, now);
  }

  function notices(now) {
    let h = '';
    if (syncState === 'auth') h += `<div class="notice"><div style="flex:1"><p><strong>This phone is signed out.</strong> Its link was turned off or is wrong. Ask for a new one and paste it here. Anything not sent yet is kept.</p>${pasteLinkHtml()}</div></div>`;
    for (const [a, b] of duplicates()) {
      if (ui.dismissed['dup:' + b.id]) continue;
      const what = b.type === 'waking' ? 'wakings' : 'sleeps';
      h += `<div class="notice"><div><p><strong>Logged twice?</strong> Two ${what} start at ${fmtT(a.start)} and ${fmtT(b.start)}.</p></div>
        <div class="chips"><button class="btn small" type="button" data-act="dup-remove" data-id="${esc(b.id)}">Remove the second</button><button class="btn quiet small" type="button" data-act="dismiss" data-key="dup:${esc(b.id)}">Both are right</button></div></div>`;
    }
    const fresh = Object.values(store.records).filter(r => !r.deleted && r.seq > store.seenSeq && r.updatedBy && r.updatedBy !== meId() && ['sleep', 'waking', 'feed', 'meal', 'routine', 'tag'].includes(r.type));
    if (fresh.length && store.me) {
      const names = [...new Set(fresh.map(r => who(r.updatedBy)))].join(' and ');
      const lines = fresh.sort((a, b) => (a.start || 0) - (b.start || 0)).slice(-4).map(r => esc(describe(r))).join('<br>');
      h += `<div class="notice"><div><p><strong>${esc(names)} logged ${fresh.length === 1 ? 'something' : fresh.length + ' things'} since you looked</strong></p><p>${lines}</p></div><button class="btn small x" type="button" data-act="seen">Got it</button></div>`;
    }
    if (!babyName() && !ui.dismissed.name) {
      h += `<div class="notice"><div style="flex:1"><p><strong>What do you call her?</strong> It goes in the title.</p>
        <div class="pair" style="margin-top:.5rem"><input type="text" id="name-quick" data-focus="name-quick" autocomplete="off" placeholder="Name or nickname"><button class="btn small" type="button" data-act="name-save">Save</button></div></div>
        <button class="btn quiet small x" type="button" data-act="dismiss" data-key="name">Skip</button></div>`;
    }
    if (!ui.dismissed.start) {
      h += `<div class="notice"><div><p><strong>Before you change anything</strong></p>
        <p>Log a normal week first: every sleep, every night waking, and how she fell asleep. That week becomes her baseline in Trends.</p>
        <p>Waking 4 to 6 times a night is more than most children her age, so it's worth a check-up too: snoring or pauses in breathing, ears, reflux, itchy skin, and iron. More in Settings.</p></div>
        <button class="btn small x" type="button" data-act="dismiss" data-key="start">OK</button></div>`;
    }
    const open = openSleep();
    if (open && open.kind !== 'night' && now - open.start > 4 * HOUR) {
      h += `<div class="notice"><div><p><strong>A nap has been running since ${fmtT(open.start)}.</strong> If she woke a while ago, open it below and set the end time.</p></div></div>`;
    }
    return h;
  }

  function describe(r) {
    const t = r.start != null ? fmtT(r.start) : '';
    switch (r.type) {
      case 'sleep': return r.kind === 'night' ? `Night ${t}${r.end ? ' to ' + fmtT(r.end) : ''}` : `Nap ${t}${r.end ? ' to ' + fmtT(r.end) : ', still asleep'}`;
      case 'waking': return `Night waking ${t}${r.end ? ', ' + fmtDur(r.end - r.start) : ''}`;
      case 'feed': return `Feed ${t}, ${label(FEEDS, r.kind)}`;
      case 'meal': return `${label(MEALS, r.kind)} ${t}`;
      case 'routine': return 'Bedtime routine';
      case 'tag': return `Day note: ${recTags(r).map(x => label(TAGS, x)).join(', ') || r.note || 'edited'}`;
      default: return 'Entry';
    }
  }

  function rowHtml(o) {
    const open = o.edit && ui.open === o.edit;
    const inner = `<div class="t">${o.t}${o.tSmall ? `<small>${o.tSmall}</small>` : ''}</div>
      <div><div class="label">${o.label}</div>${o.meta ? `<div class="meta">${o.meta}</div>` : ''}</div>
      <div class="end tnum">${o.end || ''}</div>`;
    if (!o.edit) return `<li class="row ${o.cls || ''}"><div class="row-main">${inner}</div></li>`;
    return `<li class="row ${o.cls || ''}${open ? ' is-open' : ''}"><button type="button" class="row-main" data-act="edit" data-id="${esc(o.edit)}" aria-expanded="${open}">${inner}</button>${open ? editorHtml(o.edit) : ''}</li>`;
  }

  function dayView(st, now) {
    const day = st.day;
    const plan = planFor(day, now);
    const snap = get('plan:' + day.key);
    const s = S();
    const naps = plan.naps;
    const running = st.mode === 'nap' ? st.sleep : null;
    const runningPlan = running ? naps.find(n => n.ids && n.ids.includes(running.id)) : null;

    // --- now block ---
    let stateLine, big, next = '';
    const doneNaps = naps.filter(n => n.status === 'done');
    if (running && runningPlan) {
      stateLine = `Nap ${runningPlan.i + 1}, ${runningPlan.ids.length > 1 ? 'back asleep' : 'asleep'} since ${fmtT(running.start)}`;
      big = fmtDur(now - running.start);
      if (runningPlan.pastWakeBy) next = `Past ${fmtT(runningPlan.wakeBy)}. If you want to protect bedtime, wake her gently.`;
      else next = `Up around <strong>${fmtT(runningPlan.end)}</strong>${runningPlan.wakeBy && runningPlan.wakeBy - runningPlan.end < 45 * MIN ? `, wake by ${fmtT(runningPlan.wakeBy)}` : ''}`;
    } else {
      const since = doneNaps.length ? doneNaps[doneNaps.length - 1].end : day.wake;
      stateLine = `Awake since ${fmtT(since)}`;
      big = fmtDur(now - since);
      const upcoming = naps.find(n => n.status === 'planned');
      if (upcoming) {
        if (upcoming.overdue) next = `<strong>Nap ${upcoming.i + 1}</strong> is due, whenever she's ready`;
        else if (upcoming.open) next = `<strong>Nap ${upcoming.i + 1}</strong> window is open, until ${fmtT(upcoming.window[1])}`;
        else next = `Next: <strong>Nap ${upcoming.i + 1}</strong> around ${fmtT(upcoming.start)}`;
      } else if (now < plan.bed.routineAt) {
        next = `Next: <strong>bedtime routine</strong> at ${fmtT(plan.bed.routineAt)}, asleep around ${fmtT(plan.bed.at)}`;
      } else {
        next = `<strong>Bedtime</strong> around ${fmtT(plan.bed.at)}`;
      }
    }
    const lf = lastFeed(now);
    const daySleepSoFar = dayNaps(day).reduce((a, n) => a + ((n.end == null ? now : n.end) - n.start), 0);
    let hand = '';
    if (lf) hand += `<span>Last fed <b class="tnum">${fmtT(lf.at)}</b> · ${esc(lf.what)}${lf.by ? ' · ' + esc(who(lf.by)) : ''}</span>`;
    hand += `<span>Day sleep <b class="tnum">${fmtDur(daySleepSoFar)}</b></span>`;
    let html = `<section class="now" aria-live="polite">
      <p class="state">${esc(stateLine)}</p>
      <p class="big tnum">${big}</p>
      ${next ? `<p class="next">${next}</p>` : ''}
      <p class="handover">${hand}</p>
    </section>`;
    html += notices(now);

    // --- bedtime routine ---
    const routineId = 'routine:' + day.key;
    const routine = get(routineId);
    const rStart = routineStart(routine);
    if (rStart || now >= plan.bed.routineAt - 45 * MIN) html += routineHtml(routine, plan);

    // --- timeline ---
    const rows = [];
    const night = day.night;
    const ns = night.partial ? null : E.nightStats(night, nightWakings(night), all('feed'));
    const wokeMeta = ns ? `Night: ${ns.wakings} waking${ns.wakings === 1 ? '' : 's'}, longest stretch ${fmtDur(ns.longestMin * MIN)}`
      : night.partial && night.end - night.start > HOUR ? `Asleep at ${fmtT(night.start)} last night` : '';
    rows.push({ at: day.wake, t: fmtT(day.wake), label: 'Woke up', meta: wokeMeta, edit: night.id });

    const feeds = all('feed').filter(f => f.start >= day.wake - 10 * MIN && f.start <= Math.max(now, plan.bed.at));
    const meals = all('meal').filter(m => m.start >= day.wake - 10 * MIN && m.start <= Math.max(now, plan.bed.at));
    for (const f of feeds) rows.push({ at: f.start, t: fmtT(f.start), label: 'Feed', meta: [label(FEEDS, f.kind), who(f.by || f.createdBy)].filter(Boolean).map(esc).join(' · '), edit: f.id });
    for (const m of meals) rows.push({ at: m.start, t: fmtT(m.start), label: esc(label(MEALS, m.kind)), meta: esc(m.note || ''), edit: m.id });

    const snapNaps = snap && Array.isArray(snap.naps) ? snap.naps : [];
    let firstPlanned = true;
    for (const n of naps) {
      const name = `Nap ${n.i + 1}`;
      if (n.status === 'skipped') {
        const prev = naps[n.i - 1];
        rows.push({ at: (prev && prev.end ? prev.end : day.wake) + 1, t: '', cls: 'skip', label: `${name}: skip today`, meta: n.reason === 'enough' ? 'Plenty of day sleep already.' : `Too late to fit before ${fmtT(E.clock(day.wake, s.latestNapEnd))}. Bedtime moves earlier instead.` });
        continue;
      }
      if (n.actual) {
        // A nap she was resettled from shows each sleep, the later ones as "Back to sleep".
        n.parts.forEach((part, k) => {
          const rec = get(part.id) || {};
          const run = part.end == null;
          const ghost = k === 0 && snapNaps[n.i] && Math.abs(snapNaps[n.i].start - n.start) >= 10 * MIN ? ` · <span class="ghost">planned ${fmtT(snapNaps[n.i].start)}</span>` : '';
          const bits = [run ? 'asleep now' : 'until ' + fmtT(part.end)];
          if (rec.fell) bits.push(esc(fellPhrase(rec.fell)));
          if (rec.by) bits.push(esc(who(rec.by)));
          rows.push({ at: part.start, t: fmtT(part.start), cls: run ? 'running' : '', label: k === 0 ? `<span class="tick" aria-hidden="true"></span>${name}` : 'Back to sleep', meta: bits.join(' · ') + ghost, end: fmtDur((run ? now : part.end) - part.start), edit: part.id });
        });
      } else {
        const bits = [`window ${fmtT(n.window[0])} to ${fmtT(n.window[1])}`, `about ${fmtDur(n.end - n.start)}`];
        if (n.note === 'earlier') bits.push('a bit earlier, to finish in time');
        else if (n.cut) bits.push(`finishing by ${fmtT(n.end)}`);
        let meta = bits.join(' · ');
        if (firstPlanned) meta += '<br>Wind down for 10 minutes first: quiet play, dim room.';
        firstPlanned = false;
        rows.push({ at: n.start, t: fmtT(n.start), cls: 'planned', label: name + (n.open && !n.overdue ? '<span class="badge open">window open</span>' : n.overdue ? '<span class="badge">due</span>' : ''), meta });
      }
    }

    for (const x of plan.extras || []) {
      rows.push({ at: x.start, t: fmtT(x.start), label: x.kind === 'catnap' ? 'Short doze' : 'Sleep under 3 minutes',
        meta: x.kind === 'catnap' ? `until ${fmtT(x.end)} · counts toward day sleep, not as the nap` : 'Left out of the plan. Delete it if it was a mis-tap.',
        end: fmtDur(x.end - x.start), edit: x.id });
    }

    // planned feeds and meals not yet matched by a logged one
    for (const it of plan.items) {
      const isFeed = it.kind === 'feed';
      const matched = isFeed
        ? feeds.some(f => f.start >= it.at - 45 * MIN && f.start <= it.at + 60 * MIN)
        : meals.some(m => label(MEALS, m.kind) === it.label && Math.abs(m.start - it.at) <= 2 * HOUR);
      if (matched) continue;
      if (isFeed && it.at < now - 2 * HOUR) continue;
      rows.push({ at: it.at + 1, t: fmtT(it.at), cls: 'planned', label: esc(it.label), meta: esc(it.note || '') });
    }

    // bedtime routine and bed
    if (rStart) {
      const done = routineSteps().filter((_, i) => routine['s' + i]).length;
      rows.push({ at: rStart, t: fmtT(rStart), label: 'Bedtime routine', meta: `${done} of ${routineSteps().length} steps` });
    } else {
      rows.push({ at: plan.bed.routineAt, t: fmtT(plan.bed.routineAt), cls: 'planned', label: 'Bedtime routine', meta: 'Milk feed first, then the rest of the routine. Into the cot awake.' });
    }
    const bedWhy = { 'low-day-sleep': 'A little earlier tonight: day sleep was short.', 'late-limit': `Kept inside the bedtime window (latest ${fmtT(E.clock(day.wake, s.bedLatest))}).`, 'early-limit': '', window: '' }[plan.bed.reason];
    const bedGhost = snap && snap.bed && Math.abs(snap.bed - plan.bed.at) >= 10 * MIN ? ` · <span class="ghost">planned ${fmtT(snap.bed)}</span>` : '';
    rows.push({ at: plan.bed.at, t: fmtT(plan.bed.at), cls: 'planned', label: 'Asleep for the night', meta: `window ${fmtT(plan.bed.window[0])} to ${fmtT(plan.bed.window[1])}${bedGhost}${bedWhy ? '<br>' + esc(bedWhy) : ''}` });

    // play suggestions in the longest gap of each awake stretch
    const sleepsDone = naps.filter(n => n.status !== 'skipped');
    const stretches = [];
    let from = day.wake;
    for (const n of sleepsDone) { stretches.push([from, n.start]); from = n.end; }
    stretches.push([from, plan.bed.routineAt]);
    stretches.forEach(([a, b], k) => {
      if (b - a < 60 * MIN) return;
      const inside = rows.map(r => r.at).filter(t => t > a && t < b).sort((x, y) => x - y);
      const pts = [a, ...inside, b];
      let gi = 0, gl = 0;
      for (let i = 1; i < pts.length; i++) if (pts[i] - pts[i - 1] > gl) { gl = pts[i] - pts[i - 1]; gi = i - 1; }
      if (gl < 40 * MIN) return;
      const text = k === 0 ? 'Play. Get outside if you can: morning light helps her body clock.'
        : k === stretches.length - 1 ? 'Play, then calmer after dinner.'
          : 'Play, active time.';
      rows.push({ at: pts[gi] + 2, t: '', cls: 'play', label: text, play: true });
    });

    rows.sort((a, b) => a.at - b.at);
    let list = '';
    let nowPlaced = false;
    for (const r of rows) {
      if (!nowPlaced && r.at > now) {
        list += `<li class="nowline" aria-label="Now ${fmtT(now)}"><span>${fmtT(now)}</span></li>`;
        nowPlaced = true;
      }
      list += r.play ? `<li class="row play"><div class="row-main"><div class="t"></div><div class="label">${esc(r.label)}</div></div></li>` : rowHtml(r);
    }
    const notes = plan.notes.filter(n => n.kind === 'long-afternoon').map(n => `<p>Long stretch before bed today. If she's struggling, a short catnap that ends by ${fmtT(n.catnapBy)} is fine. Otherwise go with the earlier bedtime.</p>`).join('');
    const tags = tagsFor(day.key);
    html += `<div class="section-h"><h2>Today's plan</h2><span class="aside">Rules of thumb. Follow her cues.</span></div>
      <ol class="timeline">${list}</ol>
      ${notes ? `<div class="notice"><div>${notes}</div></div>` : ''}
      ${tags.length || (get('tag:' + day.key) || {}).note ? `<p class="prose" style="margin-bottom:1rem">Day note: ${esc(tags.map(t => label(TAGS, t)).join(', '))}${(get('tag:' + day.key) || {}).note ? ' · ' + esc(get('tag:' + day.key).note) : ''}</p>` : ''}`;

    // --- dock ---
    let dockHtml = panelHtml(now, { day, plan });
    if (!dockHtml) {
      const near = rStart || now >= plan.bed.at - 90 * MIN;
      const main = running
        ? `<button class="btn primary main" type="button" data-act="awake">She's awake</button>`
        : `<button class="btn primary main" type="button" data-act="asleep" data-kind="${near ? 'night' : 'nap'}">${near ? 'Asleep for the night' : "She's asleep"}</button>`;
      dockHtml = `${main}<div class="row2">
        <button class="btn" type="button" data-act="panel" data-kind="feed">Feed</button>
        <button class="btn" type="button" data-act="panel" data-kind="meal">Meal</button>
        <button class="btn" type="button" data-act="panel" data-kind="notes">Day note</button></div>`;
    }
    return { main: html, dock: dockHtml };
  }

  function routineHtml(routine, plan) {
    const steps = routineSteps();
    const started = routineStart(routine);
    const items = steps.map((s, i) => {
      const t = routine && routine['s' + i];
      return `<li><button type="button" data-act="routine-step" data-i="${i}" aria-pressed="${!!t}"><span class="box" aria-hidden="true"></span><span class="txt">${esc(s)}</span><span class="when">${t ? fmtT(t) : ''}</span></button></li>`;
    }).join('');
    return `<section class="routine" aria-label="Bedtime routine">
      <div class="section-h" style="margin-top:0"><h2>Bedtime routine</h2>${started ? `<span class="aside">started ${fmtT(started)}</span>` : `<button class="btn small" type="button" data-act="routine-start">Start now</button>`}</div>
      ${started ? '' : `<p class="prose" style="margin-bottom:.5rem">Planned for ${fmtT(plan.bed.routineAt)}. Same steps every night, about ${esc(S().routineLen)} minutes.</p>`}
      <ol>${items}</ol>
    </section>`;
  }

  // ---------- dock panels (inline, never modal) ----------
  function adjustHtml(id, field) {
    const r = get(id);
    if (!r || r[field] == null) return '';
    return `<div class="adjust"><span>Earlier?</span>
      <button class="chip" type="button" data-act="shift" data-id="${esc(id)}" data-field="${field}" data-min="-5">−5</button>
      <button class="chip" type="button" data-act="shift" data-id="${esc(id)}" data-field="${field}" data-min="-10">−10</button>
      <button class="chip" type="button" data-act="shift" data-id="${esc(id)}" data-field="${field}" data-min="-15">−15</button>
      <input type="time" aria-label="Exact time" style="width:7.5rem" data-time="${field}" data-id="${esc(id)}" data-focus="adj-${field}" value="${hm(r[field])}"></div>`;
  }
  function chipsHtml(list, current, act, extra = '') {
    return `<div class="chips">${list.map(([v, l]) => {
      const on = Array.isArray(current) ? current.includes(v) : current === v;
      return `<button class="chip" type="button" data-act="${act}" data-value="${esc(v)}" ${extra} aria-pressed="${on}">${esc(l)}</button>`;
    }).join('')}</div>`;
  }
  function whoChips(current, act, idAttr) {
    const people = store.parents.length ? store.parents : (store.me ? [store.me] : []);
    if (people.length < 2) return '';
    return `<div class="chips">${people.map(p => `<button class="chip" type="button" data-act="${act}" ${idAttr} data-value="${esc(p.id)}" aria-pressed="${current === p.id}">${esc(p.id === meId() ? 'Me' : p.name)}</button>`).join('')}</div>`;
  }

  function panelHtml(now, ctx) {
    const p = ui.panel;
    if (!p) return '';
    const done = `<button class="btn primary" type="button" data-act="panel-close">Done</button>`;
    if (p.kind === 'asleep' || p.kind === 'awake') {
      const r = get(p.id);
      if (!r) { ui.panel = null; return ''; }
      if (p.kind === 'asleep') {
        return `<div class="panel">
          <div class="ph"><strong>Asleep at ${fmtT(r.start)}</strong><div class="seg" role="group" aria-label="Kind">
            <button type="button" data-act="set-field" data-id="${esc(r.id)}" data-field="kind" data-value="nap" aria-pressed="${r.kind !== 'night'}">Nap</button>
            <button type="button" data-act="set-field" data-id="${esc(r.id)}" data-field="kind" data-value="night" aria-pressed="${r.kind === 'night'}">Night</button></div></div>
          <div class="field"><span class="fieldset-l">How did she fall asleep?</span>${chipsHtml(FELL, r.fell, 'set-field', `data-id="${esc(r.id)}" data-field="fell"`)}</div>
          ${whoChips(r.by, 'set-field', `data-id="${esc(r.id)}" data-field="by"`) ? `<div class="field"><span class="fieldset-l">Who put her down?</span>${whoChips(r.by, 'set-field', `data-id="${esc(r.id)}" data-field="by"`)}</div>` : ''}
          ${adjustHtml(r.id, 'start')}
          ${done}</div>`;
      }
      return `<div class="panel">
        <div class="ph"><strong>Awake at ${fmtT(r.end)}</strong><span>slept ${fmtDur(r.end - r.start)}</span></div>
        ${adjustHtml(r.id, 'end')}
        ${done}</div>`;
    }
    if (p.kind === 'feed' || p.kind === 'meal') {
      const t = p.at || now;
      const list = p.kind === 'feed' ? FEEDS : MEALS;
      let suggested = null;
      if (p.kind === 'meal' && ctx && ctx.plan) {
        const near = ctx.plan.items.filter(i => i.kind === 'meal').sort((a, b) => Math.abs(a.at - now) - Math.abs(b.at - now))[0];
        if (near) suggested = (MEALS.find(m => m[1] === near.label) || [])[0] || null;
      }
      return `<div class="panel">
        <div class="ph"><strong>${p.kind === 'feed' ? 'Log a feed' : 'Log a meal'}</strong>
          <label class="adjust"><span>at</span><input type="time" style="width:7.5rem" data-act-change="panel-time" data-focus="panel-time" value="${hm(t)}"></label></div>
        <div class="chips">${list.map(([v, l]) => `<button class="chip" type="button" data-act="log-${p.kind}" data-value="${v}" aria-pressed="${v === suggested}">${esc(l)}</button>`).join('')}</div>
        <button class="btn" type="button" data-act="panel-close">Cancel</button></div>`;
    }
    if (p.kind === 'notes') {
      const key = ctx && ctx.day ? ctx.day.key : E.dayKey(now);
      const rec = get('tag:' + key) || {};
      return `<div class="panel">
        <div class="ph"><strong>Day note</strong><span>marks this day in Trends</span></div>
        ${chipsHtml(TAGS, recTags(rec), 'tag-toggle', `data-key="${esc(key)}"`)}
        <textarea data-act-change="tag-note" data-key="${esc(key)}" data-focus="tag-note" placeholder="Anything worth remembering">${esc(rec.note || '')}</textarea>
        ${done}</div>`;
    }
    if (p.kind === 'early') {
      const o = openSleep();
      const young = o && o.kind === 'night' && now - o.start < 6 * HOUR;
      return `<div class="panel">
        <div class="ph"><strong>${young ? `She went down at ${fmtT(o.start)}` : `It's before ${fmtT(E.clock(now, S().nightBefore))}`}</strong></div>
        <p class="prose">${young ? 'That was only a few hours ago, so this is probably a night waking.' : 'Wakes this early usually count as night.'} Start the day anyway, or log a night waking?</p>
        <div class="row2"><button class="btn" type="button" data-act="woke">Night waking</button><button class="btn primary" type="button" data-act="up" data-force="1">Start the day</button></div>
        <button class="btn quiet" type="button" data-act="panel-close">Cancel</button></div>`;
    }
    return '';
  }

  // ---------- editors (inline under a row) ----------
  function editorHtml(id) {
    const r = get(id);
    if (!r) return '';
    const del = `<button class="btn danger small" type="button" data-act="delete" data-id="${esc(id)}">Delete</button>`;
    const close = `<button class="btn small" type="button" data-act="edit" data-id="${esc(id)}">Close</button>`;
    const timeIn = (field, lab, opt) => `<label class="field"><span>${lab}</span><input type="time" data-time="${field}" data-id="${esc(id)}" data-focus="ed-${field}" value="${r[field] != null ? hm(r[field]) : ''}" ${opt ? '' : 'required'}></label>`;
    let body = '';
    if (r.type === 'sleep') {
      body = `<div class="pair">${timeIn('start', r.kind === 'night' ? 'Asleep at' : 'Fell asleep')}${timeIn('end', r.kind === 'night' ? 'Up for the day' : 'Woke up', true)}</div>
        <div class="field"><span class="fieldset-l">How did she fall asleep?</span>${chipsHtml(FELL, r.fell, 'set-field', `data-id="${esc(id)}" data-field="fell"`)}</div>
        ${whoChips(r.by, 'set-field', `data-id="${esc(id)}" data-field="by"`) ? `<div class="field"><span class="fieldset-l">Who put her down?</span>${whoChips(r.by, 'set-field', `data-id="${esc(id)}" data-field="by"`)}</div>` : ''}
        ${r.partial ? '<p class="prose">Only the wake time is known for this night, so it is left out of Trends.</p>' : ''}`;
    } else if (r.type === 'waking') {
      body = `<div class="pair">${timeIn('start', 'Woke')}${timeIn('end', 'Back asleep', true)}</div>
        <div class="field"><span class="fieldset-l">What helped?</span>${chipsHtml(HELPED, r.helped || [], 'toggle-helped', `data-id="${esc(id)}"`)}</div>
        ${whoChips(r.by, 'set-field', `data-id="${esc(id)}" data-field="by"`) ? `<div class="field"><span class="fieldset-l">Who went?</span>${whoChips(r.by, 'set-field', `data-id="${esc(id)}" data-field="by"`)}</div>` : ''}`;
    } else if (r.type === 'feed') {
      body = `${timeIn('start', 'Time')}<div class="field"><span class="fieldset-l">What</span>${chipsHtml(FEEDS, r.kind, 'set-field', `data-id="${esc(id)}" data-field="kind"`)}</div>`;
    } else if (r.type === 'meal') {
      body = `${timeIn('start', 'Time')}<div class="field"><span class="fieldset-l">Which</span>${chipsHtml(MEALS, r.kind, 'set-field', `data-id="${esc(id)}" data-field="kind"`)}</div>
        <label class="field"><span>Note</span><input type="text" data-text="note" data-id="${esc(id)}" data-focus="ed-note" value="${esc(r.note || '')}" placeholder="What she ate, if useful"></label>`;
    }
    const by = r.createdBy ? `<p class="prose" style="font-size:.8125rem">Logged by ${esc(who(r.createdBy, { you: 'you' }))}${r.updatedBy && r.updatedBy !== r.createdBy ? `, edited by ${esc(who(r.updatedBy, { you: 'you' }))}` : ''}</p>` : '';
    return `<div class="editor">${body}${by}<div class="row-actions">${del}${close}</div></div>`;
  }

  // ---------- night ----------
  function nightView(st, now) {
    const night = st.sleep;
    const ws = nightWakings(night);
    const w = st.waking;
    const s = settingsRec() || {};
    const lastEnd = ws.filter(x => x.end != null).reduce((a, x) => Math.max(a, x.end), night.start);
    let html = `<section class="night-view">
      <p class="since">Down for the night since ${fmtT(night.start)}${night.fell ? ' · ' + esc(fellPhrase(night.fell)) : ''}</p>`;
    if (w) {
      html += `<p class="big tnum">Awake ${fmtDur(now - w.start)}</p><p class="sub">since ${fmtT(w.start)}</p>`;
    } else {
      html += `<p class="big tnum">${fmtDur(now - lastEnd)}</p><p class="sub">asleep since ${fmtT(lastEnd)} · ${ws.length ? `${ws.length} waking${ws.length === 1 ? '' : 's'} so far` : 'no wakings yet'}</p>`;
    }
    if (s.nightPlan || s.onDuty) {
      html += `<div class="nightplan"><p class="l">Tonight's plan</p>${s.nightPlan ? `<p>${esc(s.nightPlan)}</p>` : ''}${s.onDuty ? `<p class="duty">On tonight: ${esc(s.onDuty === 'either' ? 'either of you' : who(s.onDuty, { you: 'you' }))}</p>` : ''}</div>`;
    } else if (!ui.dismissed.nightplan) {
      html += `<div class="notice" style="margin-top:1.25rem"><div><p>Agree on what you'll do when she wakes, and put it in Settings. It shows up here at night so you both do the same thing.</p></div><button class="btn small x" type="button" data-act="dismiss" data-key="nightplan">OK</button></div>`;
    }
    if (w) {
      html += `<div class="field" style="margin-top:1rem"><span class="fieldset-l">What helped?</span>${chipsHtml(HELPED, w.helped || [], 'toggle-helped', `data-id="${esc(w.id)}"`)}</div>`;
      const wc = whoChips(w.by, 'set-field', `data-id="${esc(w.id)}" data-field="by"`);
      if (wc) html += `<div class="field" style="margin-top:.75rem"><span class="fieldset-l">Who went?</span>${wc}</div>`;
    }
    const rows = [rowHtml({ t: fmtT(night.start), label: 'Asleep', meta: night.fell ? esc(label(FELL, night.fell)) : 'Tap to add how she fell asleep', edit: night.id })];
    for (const x of ws) {
      const bits = [];
      if (x.end != null) bits.push(fmtDur(x.end - x.start)); else bits.push('awake now');
      if (x.helped && x.helped.length) bits.push(x.helped.map(h => label(HELPED, h)).join(', '));
      if (x.by) bits.push(who(x.by));
      rows.push(rowHtml({ t: fmtT(x.start), label: 'Woke', meta: esc(bits.join(' · ')), edit: x.id, cls: x.end == null ? 'running' : '' }));
    }
    html += `<div class="section-h" style="margin-top:1.5rem"><h2>Tonight</h2></div><ol class="timeline wlist">${rows.join('')}</ol></section>`;

    let dockHtml = panelHtml(now, null);
    if (!dockHtml) {
      dockHtml = w
        ? `<button class="btn primary main" type="button" data-act="back-asleep">Back asleep</button><div class="row2"><button class="btn" type="button" data-act="up">Up for the day</button></div>`
        : `<button class="btn primary main" type="button" data-act="woke">She woke</button><div class="row2"><button class="btn" type="button" data-act="up">Up for the day</button></div>`;
    }
    return { main: html, dock: dockHtml };
  }

  // ---------- no day yet ----------
  function noDayView(st, now) {
    const hour = new Date(now).getHours();
    const morning = hour >= 4 && hour < 12;
    let html = notices(now);
    html += `<section class="hero-msg">
      <h2>${morning ? 'Good morning' : 'Start here'}</h2>
      <p>${morning ? 'When did she wake up for the day?' : 'Log when she woke up this morning to see today\u2019s plan. Or, if she\u2019s already down for the night, start the night.'}</p>
      <div class="pair">
        <label class="field"><span>Woke up at</span><input type="time" id="wake-at" data-focus="wake-at" value="${esc(ui.wakeAt != null ? ui.wakeAt : hm(now))}"></label>
        <label class="field"><span>Asleep last night at <span class="hint">(if you know)</span></span><input type="time" id="bed-at" data-focus="bed-at" value="${esc(ui.bedAt || '')}"></label>
      </div>
      <button class="btn primary" type="button" data-act="set-wake">Show today's plan</button>
    </section>`;
    let dockHtml = panelHtml(now, null);
    if (!dockHtml) {
      dockHtml = st.sleep
        ? `<button class="btn primary main" type="button" data-act="awake">She's awake</button>`
        : `<button class="btn main" type="button" data-act="asleep" data-kind="night">She's asleep for the night</button>`;
    }
    return { main: html, dock: dockHtml };
  }

  // ---------- trends ----------
  function nightRows() {
    const wakings = all('waking');
    const feeds = all('feed');
    const byKey = new Map();
    for (const n of all('sleep').filter(s => s.kind === 'night' && s.start != null && s.end != null && !s.partial)) {
      const st = E.nightStats(n, wakings, feeds);
      if (!st) continue;
      const prev = byKey.get(st.key);
      if (prev && prev.end - prev.start >= st.end - st.start) continue;
      byKey.set(st.key, st);
    }
    const rows = [...byKey.values()].sort((a, b) => a.start - b.start);
    for (const r of rows) {
      r.tags = tagsFor(E.dayKey(r.start));
      r.routine = !!routineStart(get('routine:' + E.dayKey(r.start)));
      // the day before this night: naps after the morning wake that started that day
      const morning = all('sleep').filter(s => s.kind === 'night' && s.end != null && s.end < r.start && r.start - s.end < 20 * HOUR).sort((a, b) => b.end - a.end)[0];
      r.daySleepMin = morning ? Math.round(all('sleep').filter(s => s.kind !== 'night' && s.start >= morning.end && s.start < r.start && s.end != null).reduce((a, s) => a + (s.end - s.start), 0) / MIN) : null;
    }
    return rows;
  }
  function avg(xs) { const v = xs.filter(x => x != null); return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null; }
  function trendsView(now) {
    const rows = nightRows();
    if (rows.length < 2) {
      return `<section class="hero-msg"><h2>Trends need a few nights</h2><p>Log bedtime, each night waking and the morning wake. After two nights, her figures start to show here, compared with her own first week.</p></section>`;
    }
    const recent = rows.slice(-7);
    const base = rows.length >= 10 ? rows.slice(0, 7) : rows.length > 7 ? rows.slice(0, rows.length - 7) : null;
    const sum = list => {
      const s = E.summarize(list);
      return Object.assign(s, { daySleep: avg(list.map(r => r.daySleepMin)), routine: list.filter(r => r.routine).length });
    };
    const R = sum(recent), B = base ? sum(base) : null;
    const dec = v => v == null ? '–' : (Math.round(v * 10) / 10).toString();
    const dur = v => v == null ? '–' : fmtDur(v * MIN);
    const clockOf = v => { if (v == null) return '–'; const m = Math.round(v) + 12 * 60; return fmtT(new Date(2026, 0, 1, Math.floor(m / 60) % 24, m % 60).getTime()); };
    const words = (a, b, more, less, eps) => a == null || b == null ? '' : Math.abs(a - b) < eps ? 'about the same' : a > b ? more : less;
    const line = (name, b, r, fmt, w, fmtB) => `<tr><td>${name}</td>${B ? `<td>${(fmtB || fmt)(b)}</td>` : ''}<td class="now-col">${fmt(r)}${B && w ? `<span class="dir">${w}</span>` : ''}</td></tr>`;
    const of = (x, n) => `${x} of ${n}`;
    let html = `<div class="section-h"><h2>Nights</h2><span class="aside">${rows.length} logged</span></div>
      <table class="compare">
        <thead><tr><th></th>${B ? `<th>Her first ${B.nights === 7 ? 'week' : B.nights + ' nights'}</th>` : ''}<th>Last ${R.nights} night${R.nights === 1 ? '' : 's'}</th></tr></thead>
        <tbody>
        ${line('Wakings a night', B && B.wakings, R.wakings, dec, B && words(R.wakings, B.wakings, 'more', 'fewer', 0.3))}
        ${line('Longest stretch', B && B.longestMin, R.longestMin, dur, B && words(R.longestMin, B.longestMin, 'longer', 'shorter', 15))}
        ${line('Awake at night', B && B.awakeMin, R.awakeMin, dur, B && words(R.awakeMin, B.awakeMin, 'more', 'less', 5))}
        ${line('Night feeds', B && B.feeds, R.feeds, dec, B && words(R.feeds, B.feeds, 'more', 'fewer', 0.3))}
        ${line('Asleep at', B && B.bedMin, R.bedMin, clockOf, B && words(R.bedMin, B.bedMin, 'later', 'earlier', 10))}
        ${line('Night sleep', B && B.sleepMin, R.sleepMin, dur, B && words(R.sleepMin, B.sleepMin, 'more', 'less', 15))}
        ${line('Day sleep', B && B.daySleep, R.daySleep, dur, B && words(R.daySleep, B.daySleep, 'more', 'less', 15))}
        ${line('Fell asleep in cot awake', B && B.cotAwake, R.cotAwake, v => v == null ? '–' : of(v, R.nights), '', v => v == null ? '–' : of(v, B.nights))}
        ${line('Bedtime routine', B && B.routine, R.routine, v => v == null ? '–' : of(v, R.nights), '', v => v == null ? '–' : of(v, B.nights))}
        </tbody></table>`;
    const last = rows.slice(-28);
    html += barChart('wakings', last, r => r.wakings, v => `${v} waking${v === 1 ? '' : 's'}`, 'Night wakings', 'Each bar is one night. Lighter bars have a day note.');
    html += barChart('longest', last, r => r.longestMin / 60, v => fmtDur(v * HOUR), 'Longest stretch asleep', 'In hours.');
    html += `<details class="table"><summary>Show every night as a table</summary><table class="ntable">
      <thead><tr><th>Night</th><th>Asleep</th><th>Wakings</th><th>Longest</th><th>Awake</th><th>Feeds</th><th>Fell asleep</th></tr></thead><tbody>
      ${rows.slice().reverse().map(r => `<tr><td>${fmtDayShort(r.start)}${r.tags.length ? ' ' + r.tags.map(t => TAG_MARK[t] || '').join('') : ''}</td><td>${fmtT(r.start)}</td><td>${r.wakings}</td><td>${fmtDur(r.longestMin * MIN)}</td><td>${fmtDur(r.awakeMin * MIN)}</td><td>${r.feeds}</td><td>${esc(label(FELL, r.fell) || '–')}</td></tr>`).join('')}
      </tbody></table></details>
      <div class="prose" style="margin:1.5rem 0 2rem"><p>Compare her with her own first week, not with other babies. After any change, a few bumpy nights are normal before things settle.</p><p>Day notes: S sick, T teething, V vaccination, Tr travel.</p></div>`;
    void now;
    return html;
  }
  function niceMax(v) {
    if (v <= 4) return 4;
    if (v <= 6) return 6;
    if (v <= 8) return 8;
    if (v <= 12) return 12;
    return Math.ceil(v / 4) * 4;
  }
  function barChart(id, rows, value, fmt, title, cap) {
    const W = 340, H = 150, padL = 24, padR = 4, padT = 8, padB = 34;
    const plotW = W - padL - padR, plotH = H - padT - padB;
    const vals = rows.map(value);
    const max = niceMax(Math.max(1, ...vals));
    const band = plotW / Math.max(rows.length, 7);
    const bw = Math.max(3, Math.min(24, band - 2));
    const y0 = padT + plotH;
    const ticks = [0, max / 2, max];
    let svg = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(title)}, last ${rows.length} nights">`;
    for (const t of ticks) {
      const y = y0 - (t / max) * plotH;
      svg += `<line class="grid" x1="${padL}" x2="${W - padR}" y1="${y}" y2="${y}"/><text class="axis" x="${padL - 6}" y="${y + 3.5}" text-anchor="end">${Math.round(t * 10) / 10}</text>`;
    }
    rows.forEach((r, i) => {
      const v = vals[i];
      const x = padL + i * band + (band - bw) / 2;
      const h = (v / max) * plotH;
      if (h > 0.5) {
        const rad = Math.min(4, bw / 2, h);
        const y = y0 - h;
        svg += `<path class="bar${r.tags.length ? ' tagged' : ''}" d="M${x},${y0} V${y + rad} Q${x},${y} ${x + rad},${y} H${x + bw - rad} Q${x + bw},${y} ${x + bw},${y + rad} V${y0} Z"/>`;
      }
      if (r.tags.length) svg += `<text class="tagmark" x="${x + bw / 2}" y="${y0 + 11}" text-anchor="middle">${esc(TAG_MARK[r.tags[0]] || '•')}</text>`;
      const tipText = `${fmtDay(r.start)}: ${fmt(v)}${r.tags.length ? ' · ' + r.tags.map(t => label(TAGS, t).toLowerCase()).join(', ') : ''}`;
      svg += `<rect class="hit" x="${padL + i * band}" y="${padT}" width="${band}" height="${plotH + 14}" data-act="tip" data-chart="${id}" data-i="${i}" tabindex="0" role="button" aria-label="${esc(tipText)}"/>`;
    });
    const idxs = [...new Set([0, Math.floor((rows.length - 1) / 2), rows.length - 1])];
    for (const i of idxs) {
      const x = padL + i * band + band / 2;
      svg += `<text class="axis" x="${x}" y="${H - 4}" text-anchor="${i === 0 ? 'start' : i === rows.length - 1 ? 'end' : 'middle'}">${esc(fmtDayShort(rows[i].start))}</text>`;
    }
    svg += '</svg>';
    const sel = ui.tip[id];
    const tip = sel != null && rows[sel] ? `${fmtDay(rows[sel].start)}: ${fmt(vals[sel])}${rows[sel].tags.length ? ' · ' + rows[sel].tags.map(t => label(TAGS, t).toLowerCase()).join(', ') : ''}` : 'Tap a bar for that night.';
    return `<figure class="chart" style="margin-inline:0"><h3>${esc(title)}</h3><p class="cap">${esc(cap)}</p>${svg}<p class="tip" aria-live="polite">${esc(tip)}</p></figure>`;
  }

  // ---------- settings ----------
  const PLAN_FIELDS = [
    { k: 'targetWake', type: 'time', l: 'Start of day', hint: 'used until you log the morning wake' },
    { k: 'nightBefore', type: 'time', l: 'Wakes before this count as night' },
    { k: 'ww', i: 0, l: 'Awake before nap 1', unit: 'min', two: true },
    { k: 'ww', i: 1, l: 'Awake before nap 2', unit: 'min', two: true },
    { k: 'ww', i: 2, l: 'Awake before bed', unit: 'min', two: true },
    { k: 'napLen', i: 0, l: 'Nap 1 length', unit: 'min', two: true },
    { k: 'napLen', i: 1, l: 'Nap 2 length', unit: 'min', two: true },
    { k: 'wwOne', i: 0, l: 'Awake before the nap', unit: 'min', one: true },
    { k: 'wwOne', i: 1, l: 'Awake before bed', unit: 'min', one: true },
    { k: 'napLenOne', l: 'Nap length', unit: 'min', one: true },
    { k: 'nap1Earliest', type: 'time', l: 'First nap no earlier than' },
    { k: 'latestNapEnd', type: 'time', l: 'Naps finish by' },
    { k: 'napMax', l: 'Longest single nap', unit: 'min' },
    { k: 'daySleepMax', l: 'Most day sleep in total', unit: 'min' },
    { k: 'bedUsual', type: 'time', l: 'Usual bedtime' },
    { k: 'bedEarliest', type: 'time', l: 'Earliest bedtime' },
    { k: 'bedLatest', type: 'time', l: 'Latest bedtime' },
    { k: 'bedMaxShift', l: 'Bedtime moves earlier by at most', unit: 'min' },
    { k: 'shortNap', l: 'A nap under this is short', unit: 'min' },
    { k: 'shortNapCut', l: 'After a short nap, next wake window shorter by', unit: 'min' },
    { k: 'lowSleep', i: 0, l: 'Day sleep under', unit: 'min' },
    { k: 'lowShift', i: 0, l: 'brings bedtime earlier by', unit: 'min' },
    { k: 'lowSleep', i: 1, l: 'Day sleep under', unit: 'min' },
    { k: 'lowShift', i: 1, l: 'brings bedtime earlier by', unit: 'min' },
    { k: 'routineLen', l: 'Bedtime routine length', unit: 'min' },
  ];
  function settingsView() {
    const s = S();
    const rec = settingsRec() || {};
    const field = f => {
      const v = f.i != null ? s[f.k][f.i] : s[f.k];
      const def = f.i != null ? E.DEFAULTS[f.k][f.i] : E.DEFAULTS[f.k];
      const id = `set-${f.k}-${f.i == null ? 'x' : f.i}`;
      if (f.type === 'time') {
        return `<label class="field" for="${id}"><span>${esc(f.l)}${f.hint ? ` <span class="hint">(${esc(f.hint)})</span>` : ''}</span><input id="${id}" type="time" data-set="${f.k}" data-focus="${id}" value="${esc(v)}" required><span class="hint" style="font-size:.75rem">${v === def ? 'default' : 'default ' + esc(def)}</span></label>`;
      }
      return `<label class="field" for="${id}"><span>${esc(f.l)}</span><input id="${id}" type="number" inputmode="numeric" min="0" max="720" step="5" data-set="${f.k}" ${f.i != null ? `data-i="${f.i}"` : ''} data-focus="${id}" value="${esc(v)}"><span class="hint" style="font-size:.75rem">${v >= 60 ? fmtDur(v * MIN) + ' · ' : ''}${Number(v) === def ? 'default' : 'default ' + def}</span></label>`;
    };
    const two = s.napCount === 2;
    const parents = store.parents;
    let html = `<section class="set"><h2>Names</h2><div class="grid two">
      <label class="field" for="baby-name"><span>Her name</span><input id="baby-name" type="text" autocomplete="off" data-act-change="baby-name" data-focus="baby-name" value="${esc(rec.babyName || '')}" placeholder="Name or nickname"></label>
      <label class="field" for="my-name"><span>Your name</span><input id="my-name" type="text" autocomplete="off" data-act-change="my-name" data-focus="my-name" value="${esc(store.me ? store.me.name : '')}"></label>
    </div></section>

    <section class="set"><h2>Tonight's plan</h2><p class="lead">What you've agreed to do when she wakes. It shows on the night screen, so you both do the same thing. For example: whoever is on goes in; no feed before 2am; back in the cot awake.</p>
      <div class="grid"><textarea id="night-plan" data-act-change="night-plan" data-focus="night-plan">${esc(rec.nightPlan || '')}</textarea>
      ${parents.length ? `<div class="field"><span class="fieldset-l">On tonight</span><div class="chips">${[...parents.map(p => [p.id, p.id === meId() ? 'Me' : p.name]), ['either', 'Either']].map(([v, l]) => `<button class="chip" type="button" data-act="duty" data-value="${esc(v)}" aria-pressed="${rec.onDuty === v}">${esc(l)}</button>`).join('')}</div></div>` : ''}
    </div></section>

    <section class="set"><h2>Day plan</h2><p class="lead">These are rules of thumb from common schedules for a child about 12 months old, not medical targets. Change anything to fit her; both phones use the same values.</p>
      <div class="grid">
        <div class="field"><span class="fieldset-l">Naps a day</span><div class="seg" role="group" aria-label="Naps a day"><button type="button" data-act="nap-count" data-value="2" aria-pressed="${two}">Two</button><button type="button" data-act="nap-count" data-value="1" aria-pressed="${!two}">One</button></div>
        <span class="hint" style="font-size:.8125rem">Most children move to one nap between 12 and 18 months, often nearer 15 to 18. Keep two until she fights the second nap for a week or two.</span></div>
        <div class="grid two">${PLAN_FIELDS.filter(f => !f.one && !f.two && f.k !== 'lowSleep' && f.k !== 'lowShift').slice(0, 2).map(field).join('')}</div>
        <div class="grid two">${PLAN_FIELDS.filter(f => two ? f.two : f.one).map(field).join('')}</div>
        <div class="grid two">${PLAN_FIELDS.filter(f => !f.one && !f.two && !['targetWake', 'nightBefore', 'lowSleep', 'lowShift'].includes(f.k)).map(field).join('')}</div>
        <div class="grid two">${PLAN_FIELDS.filter(f => f.k === 'lowSleep' || f.k === 'lowShift').map(field).join('')}</div>
        <label class="toggle"><span>Show meals and feeds in the plan</span><input type="checkbox" data-act-change="show-meals" ${s.showMeals ? 'checked' : ''}></label>
        <div><button class="btn small" type="button" data-act="reset-plan">${ui.confirm === 'reset-plan' ? 'Tap again to reset' : 'Reset day plan to defaults'}</button></div>
      </div></section>

    <section class="set"><h2>Bedtime routine</h2><p class="lead">The same short steps every night. Feeding first, then teeth, keeps the feed apart from falling asleep.</p>
      <ol class="steps">${routineSteps().map((st, i) => `<li><input type="text" aria-label="Step ${i + 1}" data-step="${i}" data-focus="step-${i}" value="${esc(st)}"><button class="btn small" type="button" data-act="step-remove" data-i="${i}" aria-label="Remove step ${i + 1}">Remove</button></li>`).join('')}</ol>
      <div class="chips" style="margin-top:.6rem"><button class="btn small" type="button" data-act="step-add">Add a step</button><button class="btn quiet small" type="button" data-act="steps-reset">Use the default steps</button></div>
    </section>

    <section class="set"><h2>Worth knowing</h2><div class="prose">
      <p><strong>See your doctor first.</strong> Waking 4 to 6 times a night is above the usual range at this age (0 to about 2.5). Ask about snoring, gasping or pauses in breathing, ear infections, reflux, itchy eczema, and iron, especially while she breastfeeds a lot and eats little iron-rich food.</p>
      <p><strong>Get help straight away</strong> for breathing pauses with a colour change, laboured breathing, a high fever, or if she seems very unwell.</p>
      <p><strong>What helps most</strong> is usually how she falls asleep, more than nap timing: feed at the start of the routine, then into the cot awake. A routine alone rarely fixes frequent waking; pick a settling approach you both apply the same way.</p>
      <ul>
        <li>No melatonin or sleep medicines without a doctor.</li>
        <li>Teething: no numbing gels for under-2s, no amber or teething necklaces.</li>
        <li>Naps in a car seat or pram: stay close, and move her to the cot when you can.</li>
        <li>Brush her teeth after the last feed of the evening.</li>
        <li>Mark sick days with a day note and go with what she needs.</li>
      </ul></div></section>

    <section class="set"><h2>Your data</h2><div class="prose"><p>Saved on this phone and on your own Cloudflare Worker. Nothing goes anywhere else.${lastSynced ? ` Last synced ${fmtT(lastSynced)}.` : ''}</p></div>
      <div class="chips" style="margin-top:.6rem"><button class="btn small" type="button" data-act="export-csv">Download sleep diary (CSV)</button><button class="btn small" type="button" data-act="export-json">Download everything (JSON)</button></div></section>

    <section class="set"><h2>This phone</h2><div class="prose"><p>Signed in as ${esc(store.me ? store.me.name : 'unknown')}. Version ${esc(VERSION)}.</p>
      <p>Signing out clears the log from this phone. The Home Screen icon keeps your link and signs back in, so delete the icon too. To stop your link working anywhere, ask for it to be turned off.</p></div>
      <div style="margin-top:.6rem"><button class="btn small danger" type="button" data-act="signout">${ui.confirm === 'signout' ? signoutConfirmText() : 'Sign out of this phone'}</button></div></section>`;
    return html;
  }

  function signoutConfirmText() {
    const n = Object.values(store.outbox).reduce((a, o) => a + o.changes.length, 0);
    return n ? `${n} change${n === 1 ? '' : 's'} not sent yet will be lost. Tap again to sign out anyway` : 'Tap again to sign out';
  }

  // ---------- actions ----------
  // Logged times are whole minutes: cleaner diaries, and both phones agree on what they show.
  function nowMs() { return Math.floor(Date.now() / MIN) * MIN; }
  function logAsleep(kind) {
    const now = nowMs();
    const open = openSleep();
    if (open) return;
    const rec = create('sleep', { kind, start: now, end: null, by: meId() });
    openPanel({ kind: 'asleep', id: rec.id });
    render(true);
  }
  function openPanel(p) {
    const mode = stateNow(Date.now()).mode;
    ui.panel = Object.assign(p, { opened: Date.now(), night: mode === 'night' || mode === 'night-awake' });
  }
  function logAwake() {
    const open = openSleep();
    if (!open) return;
    update(open.id, { end: nowMs() });
    openPanel({ kind: 'awake', id: open.id });
    render(true);
  }
  function upForDay(force) {
    const now = nowMs();
    const s = S();
    const night = openSleep();
    const young = night && night.kind === 'night' && now - night.start < 6 * HOUR;
    if (!force && (now < E.clock(now, s.nightBefore) || young)) { openPanel({ kind: 'early' }); render(true); return; }
    if (night && night.kind === 'night') {
      const w = openWaking(night);
      if (w) update(w.id, { end: now });
      update(night.id, { end: now });
      ui.panel = null;
      ensureSnapshot({ wake: now, key: E.dayKey(now) });
      toast(`Day started at ${fmtT(now)}`, 'Undo', () => { update(night.id, { end: null }); if (w) update(w.id, { end: null }); });
    }
    render(true);
  }
  function toggleIn(list, v) { const a = Array.isArray(list) ? list.slice() : []; const i = a.indexOf(v); if (i >= 0) a.splice(i, 1); else a.push(v); return a; }

  function setTime(id, field, value) {
    const r = get(id);
    if (!r || !value && field === 'start') return;
    if (!value) {
      if (field === 'end') {
        const other = r.type === 'sleep' ? openSleep() : null;
        if (other && other.id !== id) { toast('Another sleep is still open.'); return; }
        update(id, { end: null });
      }
      return;
    }
    let t;
    const now = nowMs();
    if (field === 'start') {
      // A typed time can belong to the day before or after (19:30 for a night tapped at 00:10).
      // Take the nearest date that is not in the future, comes before the end and gives a
      // believable length.
      const base = r.start != null ? r.start : now;
      const maxLen = r.type === 'waking' ? 4 * HOUR : r.type === 'sleep' ? (r.kind === 'night' ? 16 * HOUR : 6 * HOUR) : Infinity;
      const past = [-1, 0, 1].map(o => onDate(base, value, o)).filter(c => c <= now + 5 * MIN);
      const ok = past.filter(c => r.end != null ? c < r.end && r.end - c <= maxLen : r.type === 'feed' || r.type === 'meal' || now - c <= maxLen);
      if (!ok.length) { toast(past.length && r.end != null ? 'That is after the end time.' : 'That time is in the future.'); render(true); return; }
      t = ok.sort((a, b) => Math.abs(a - base) - Math.abs(b - base))[0];
    } else {
      t = onDate(r.start, value);
      if (t <= r.start) t = onDate(r.start, value, 1);
      if (t > now + 5 * MIN) { toast('That time is in the future.'); render(true); return; }
    }
    update(id, { [field]: t });
    if (r.type === 'sleep' && r.kind === 'night' && field === 'end') ensureSnapshot({ wake: t, key: E.dayKey(t) });
  }

  function download(name, text, type) {
    const blob = new Blob([text], { type });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
  }
  function csvDiary() {
    const q = v => `"${String(v == null ? '' : v).replace(/"/g, '""')}"`;
    const iso = ms => ms == null ? '' : new Date(ms).toISOString();
    const local = ms => ms == null ? '' : `${E.dayKey(ms)} ${hm(ms)}`;
    const lines = [['type', 'start_local', 'end_local', 'minutes', 'detail', 'by', 'start_utc', 'end_utc'].join(',')];
    const recs = Object.values(store.records).filter(r => !r.deleted && ['sleep', 'waking', 'feed', 'meal'].includes(r.type) && r.start != null).sort((a, b) => a.start - b.start);
    for (const r of recs) {
      const detail = r.type === 'sleep' ? [r.kind, label(FELL, r.fell)].filter(Boolean).join(' / ')
        : r.type === 'waking' ? (r.helped || []).map(h => label(HELPED, h)).join(' / ')
          : r.type === 'feed' ? label(FEEDS, r.kind) : label(MEALS, r.kind);
      lines.push([r.type, local(r.start), local(r.end), r.end != null ? Math.round((r.end - r.start) / MIN) : '', detail, who(r.by || r.createdBy, { you: store.me ? store.me.name : 'me' }), iso(r.start), iso(r.end)].map(q).join(','));
    }
    return lines.join('\n');
  }

  document.addEventListener('click', e => {
    const el = e.target.closest('[data-act]');
    if (!el || el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') return;
    const act = el.dataset.act;
    const id = el.dataset.id;
    const v = el.dataset.value;
    if (act !== 'reset-plan' && act !== 'signout') ui.confirm = null;
    switch (act) {
      case 'tab': ui.tab = el.dataset.tab; ui.open = null; ui.panel = null; persistUi(); render(true); window.scrollTo(0, 0); break;
      case 'sync-now': sync(); break;
      case 'asleep': logAsleep(el.dataset.kind === 'night' ? 'night' : 'nap'); break;
      case 'awake': logAwake(); break;
      case 'woke': {
        const night = openSleep();
        if (night && night.kind === 'night' && !openWaking(night)) create('waking', { start: nowMs(), end: null, helped: [], by: meId() });
        ui.panel = null;
        render(true);
        break;
      }
      case 'back-asleep': {
        const night = openSleep();
        const w = night && openWaking(night);
        if (w) { update(w.id, { end: nowMs() }); toast(`Back asleep at ${fmtT(nowMs())}`, 'Undo', () => update(w.id, { end: null })); }
        break;
      }
      case 'up': upForDay(!!el.dataset.force); break;
      case 'panel': openPanel({ kind: el.dataset.kind }); render(true); break;
      case 'panel-close': ui.panel = null; render(true); break;
      case 'log-feed': case 'log-meal': {
        const at = (ui.panel && ui.panel.at) || nowMs();
        const type = act === 'log-feed' ? 'feed' : 'meal';
        const rec = create(type, { start: at, kind: v, by: meId() });
        ui.panel = null;
        toast(`${type === 'feed' ? 'Feed' : label(MEALS, v)} logged at ${fmtT(at)}`, 'Undo', () => update(rec.id, { deleted: true }));
        render(true);
        break;
      }
      // Records with a fixed id (one per day) only ever send the fields this tap changed, so a
      // phone that has not seen the other's version yet cannot overwrite it.
      case 'tag-toggle': {
        const key = el.dataset.key;
        const rid = 'tag:' + key;
        const rec = store.records[rid];
        const f = 't_' + v;
        put(Object.assign({}, rec || { id: rid, type: 'tag' }, { day: key, [f]: !(rec && rec[f]) }), ['day', f]);
        break;
      }
      case 'routine-start': {
        const day = currentDay(nowMs());
        if (!day) break;
        const rid = 'routine:' + day.key;
        put(Object.assign({}, store.records[rid] || { id: rid, type: 'routine' }, { day: day.key, start: nowMs() }), ['day', 'start']);
        break;
      }
      case 'routine-step': {
        const day = currentDay(nowMs());
        if (!day) break;
        const rid = 'routine:' + day.key;
        const f = 's' + el.dataset.i;
        const rec = store.records[rid];
        put(Object.assign({}, rec || { id: rid, type: 'routine' }, { day: day.key, [f]: rec && rec[f] ? null : nowMs() }), ['day', f]);
        break;
      }
      case 'set-field': {
        const r = get(id);
        if (!r) break;
        const field = el.dataset.field;
        update(id, { [field]: field === 'kind' ? v : r[field] === v ? null : v });
        break;
      }
      case 'toggle-helped': { const r = get(id); if (r) update(id, { helped: toggleIn(r.helped, v) }); break; }
      case 'shift': {
        const r = get(id);
        const f = el.dataset.field;
        if (!r || r[f] == null) break;
        const t = r[f] + Number(el.dataset.min) * MIN;
        if (f === 'end' && t <= r.start) { toast('That is before she fell asleep.'); break; }
        update(id, { [f]: t });
        break;
      }
      case 'edit': ui.open = ui.open === id ? null : id; render(true); break;
      case 'delete': {
        const r = get(id);
        if (!r) break;
        const what = r.type === 'sleep' ? (r.kind === 'night' ? 'Night' : 'Nap') : r.type === 'waking' ? 'Waking' : r.type === 'feed' ? 'Feed' : 'Meal';
        remove(id, what);
        break;
      }
      case 'dup-remove': remove(id, 'Duplicate'); break;
      case 'dismiss': ui.dismissed[el.dataset.key] = true; persistUi(); render(true); break;
      case 'seen': store.seenSeq = store.seq; persist(); render(true); break;
      case 'name-save': { const inp = $('#name-quick'); const n = inp && inp.value.trim(); if (n) setSetting({ babyName: n.slice(0, 40) }); break; }
      case 'paste-link': {
        const inp = $('#new-link');
        const got = inspectJoin(inp && inp.value);
        const link = got.link;
        if (!link) {
          toast({
            damaged: 'That link looks cut short or changed. Copy the whole link again.',
            other: 'That link is for a different server.',
          }[got.why] || "That isn't an invite link for this app. Copy the whole link, from https to the end.");
          break;
        }
        const prev = auth;
        if (!signIn(link)) { toast('That link is for another server, and this phone still has entries to send.'); break; }
        if (prev && prev.u === link.u && prev.k !== link.k) {
          const a = load(KEYS.auth, {});
          a.old = [...(a.old || []), prev.k].slice(-5);
          saveKey(KEYS.auth, a);
        }
        history.replaceState(null, '', location.pathname + location.search + '#join=' + link.token);
        location.reload();
        break;
      }
      case 'set-wake': {
        const now = nowMs();
        const w = $('#wake-at').value;
        if (!w) { toast('Add the time she woke.'); break; }
        let wake = onDate(now, w);
        if (wake > now + 5 * MIN) { toast('That time is in the future.'); break; }
        const b = $('#bed-at').value;
        let bed = null;
        if (b) { bed = onDate(now, b, Number(b.slice(0, 2)) >= 12 ? -1 : 0); if (bed >= wake) bed = null; }
        let open = openSleep();
        if (open && open.kind !== 'night' && open.start < wake) {
          // a nap nobody ended: close it before the night it must have run into
          update(open.id, { end: Math.min(bed || wake, open.start + S().napMax * MIN) });
          open = null;
        }
        if (open && open.kind === 'night') update(open.id, { end: wake });
        else if (bed) create('sleep', { kind: 'night', start: bed, end: wake, partial: true, by: meId() });
        else create('sleep', { kind: 'night', start: wake - MIN, end: wake, partial: true, by: meId() });
        ui.wakeAt = null; ui.bedAt = null;
        ensureSnapshot({ wake, key: E.dayKey(wake) });
        break;
      }
      case 'tip': ui.tip[el.dataset.chart] = Number(el.dataset.i); render(true); break;
      case 'duty': setSetting({ onDuty: (settingsRec() || {}).onDuty === v ? null : v }); break;
      case 'nap-count': setSetting({ napCount: Number(v) }); break;
      case 'reset-plan': {
        if (ui.confirm !== 'reset-plan') { ui.confirm = 'reset-plan'; render(true); break; }
        ui.confirm = null;
        const patch = {};
        for (const k of Object.keys(E.DEFAULTS)) patch[k] = undefined;
        if (store.records.settings) update('settings', patch);
        toast('Day plan back to defaults');
        break;
      }
      case 'step-add': setSetting({ routineSteps: [...routineSteps(), 'New step'] }); break;
      case 'step-remove': { const a = routineSteps().slice(); a.splice(Number(el.dataset.i), 1); setSetting({ routineSteps: a.length ? a : null }); break; }
      case 'steps-reset': setSetting({ routineSteps: null }); break;
      case 'export-csv': download(`sleep-diary-${E.dayKey(nowMs())}.csv`, csvDiary(), 'text/csv'); break;
      case 'export-json': download(`our-day-${E.dayKey(nowMs())}.json`, JSON.stringify(Object.values(store.records), null, 1), 'application/json'); break;
      case 'signout': {
        if (ui.confirm !== 'signout') { ui.confirm = 'signout'; if (Object.keys(store.outbox).length) sync(); render(true); break; }
        localStorage.removeItem(KEYS.auth);
        localStorage.removeItem(KEYS.store);
        auth = null;
        if (/join=/.test(location.hash)) history.replaceState(null, '', location.pathname + location.search);
        location.reload();
        break;
      }
      default: break;
    }
  });

  document.addEventListener('keydown', e => {
    if ((e.key === 'Enter' || e.key === ' ') && e.target.matches && e.target.matches('rect.hit')) { e.preventDefault(); e.target.dispatchEvent(new MouseEvent('click', { bubbles: true })); }
    if (e.key === 'Enter' && e.target.id === 'name-quick') { const n = e.target.value.trim(); if (n) setSetting({ babyName: n.slice(0, 40) }); }
    if (e.key === 'Enter' && e.target.type === 'time') e.target.blur();
  });

  // Time inputs are saved when they lose focus, not on change: iPhone's picker sends a change
  // every time one wheel stops, long before the time is finished.
  function commitTime(el) {
    if (el.dataset.time) setTime(el.dataset.id, el.dataset.time, el.value);
    else if (el.dataset.set) saveSetting(el);
    else if (el.dataset.actChange === 'panel-time') setPanelTime(el.value);
    el.defaultValue = el.value;
  }
  function setPanelTime(value) {
    if (!ui.panel || !value) return;
    const t = onDate(nowMs(), value);
    ui.panel.at = t > nowMs() + 5 * MIN ? onDate(nowMs(), value, -1) : t;
  }
  function saveSetting(el) {
    const k = el.dataset.set;
    const s = S();
    let val;
    if (el.type === 'time') { if (!/^\d\d:\d\d$/.test(el.value)) { render(true); return; } val = el.value; }
    else {
      const n = Math.round(Number(el.value));
      if (!Number.isFinite(n) || n < 0 || n > 720) { toast('Use a number of minutes from 0 to 720.'); render(true); return; }
      if (el.dataset.i != null) { val = s[k].slice(); val[Number(el.dataset.i)] = n; } else val = n;
    }
    setSetting({ [k]: val });
  }
  document.addEventListener('input', e => {
    if (e.target.id === 'wake-at') ui.wakeAt = e.target.value;
    if (e.target.id === 'bed-at') ui.bedAt = e.target.value;
  });

  document.addEventListener('change', e => {
    const el = e.target;
    if (el.id === 'wake-at') { ui.wakeAt = el.value; return; }
    if (el.id === 'bed-at') { ui.bedAt = el.value; return; }
    if (el.type === 'time') return; // saved on focusout
    if (el.dataset.text) { update(el.dataset.id, { [el.dataset.text]: el.value.trim().slice(0, 300) }); return; }
    if (el.dataset.set) { saveSetting(el); return; }
    if (el.dataset.step != null) {
      const a = routineSteps().slice();
      const txt = el.value.trim().slice(0, 80);
      if (txt) a[Number(el.dataset.step)] = txt; else a.splice(Number(el.dataset.step), 1);
      setSetting({ routineSteps: a.length ? a : null });
      return;
    }
    switch (el.dataset.actChange) {
      case 'tag-note': {
        const key = el.dataset.key;
        const rid = 'tag:' + key;
        put(Object.assign({}, store.records[rid] || { id: rid, type: 'tag' }, { day: key, note: el.value.trim().slice(0, 500) }), ['day', 'note']);
        break;
      }
      case 'baby-name': setSetting({ babyName: el.value.trim().slice(0, 40) }); break;
      case 'night-plan': setSetting({ nightPlan: el.value.trim().slice(0, 600) }); break;
      case 'show-meals': setSetting({ showMeals: el.checked }); break;
      case 'my-name': {
        const n = el.value.trim().slice(0, 40);
        if (!n) break;
        api('PATCH', '/me', { name: n }).then(r => {
          store.me = r.parent;
          const p = store.parents.find(x => x.id === r.parent.id);
          if (p) p.name = r.parent.name;
          persist();
          toast('Name saved');
          render();
        }).catch(() => toast('Could not save your name. Try again when online.'));
        break;
      }
      default: break;
    }
  });
  document.addEventListener('focusout', e => {
    const el = e.target;
    if (el && el.tagName === 'INPUT' && el.type === 'time' && el.value !== el.defaultValue && el.isConnected) commitTime(el);
    setTimeout(() => { if (pending && !busy()) render(); }, 0);
  });

  // ---------- toast ----------
  let toastTimer = null;
  function toast(text, actionLabel, action) {
    const host = $('#toast-host');
    host.innerHTML = `<div class="toast${dock.hidden ? ' nodock' : ''}" role="status"><span>${esc(text)}</span>${actionLabel ? `<button type="button">${esc(actionLabel)}</button>` : ''}</div>`;
    const t = host.firstElementChild;
    t.style.bottom = (dock.hidden ? 16 : dock.offsetHeight + 12) + 'px';
    if (actionLabel) t.querySelector('button').addEventListener('click', () => { host.innerHTML = ''; action(); });
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { host.innerHTML = ''; }, actionLabel ? 6000 : 3000);
  }

  // ---------- lifecycle ----------
  let visibleSince = document.visibilityState === 'visible' ? Date.now() : 0;
  let hiddenAt = 0;
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      if (hiddenAt && Date.now() - hiddenAt > 2 * MIN) ui.panel = null;
      hiddenAt = 0;
      visibleSince = Date.now();
      sync();
      render();
      checkVersion();
    } else {
      if (ui.tab === 'today' && visibleSince && Date.now() - visibleSince > 8000 && syncState === 'ok') { store.seenSeq = store.seq; persist(); }
      visibleSince = 0;
      hiddenAt = Date.now();
    }
  });
  window.addEventListener('online', () => sync());
  window.addEventListener('hashchange', () => {
    const j = readJoin();
    if (j && (!auth || j.u !== auth.u || (j.k !== auth.k && !(auth.old || []).includes(j.k)))) location.reload();
  });
  // Another tab of the app saved: take its records and queue, keeping changes this tab has not sent.
  window.addEventListener('storage', e => {
    if (e.key !== KEYS.store || !e.newValue) return;
    let other;
    try { other = JSON.parse(e.newValue); } catch { return; }
    for (const id of Object.keys(other.records || {})) {
      const pend = pendingFields(id);
      store.records[id] = pend.length ? overlay(other.records[id], store.records[id] || {}, pend) : other.records[id];
    }
    for (const id of Object.keys(other.outbox || {})) {
      const o = store.outbox[id] || (store.outbox[id] = { changes: [] });
      for (const c of other.outbox[id].changes || []) if (!o.changes.some(x => x.cid === c.cid)) o.changes.push(c);
    }
    store.seq = Math.max(store.seq || 0, other.seq || 0);
    store.seenSeq = Math.max(store.seenSeq || 0, other.seenSeq || 0);
    if ((other.meAt || 0) > (store.meAt || 0)) { store.me = other.me; store.parents = other.parents || []; store.meAt = other.meAt; }
    render();
  });
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => render());
  setInterval(() => { if (document.visibilityState === 'visible') sync(); }, 15000);
  setInterval(() => { if (document.visibilityState === 'visible') render(); }, 20000);

  // Pick up a new version of the page when it is safe: hidden or idle, nothing open.
  let checkedAt = 0;
  async function checkVersion() {
    if (VERSION === 'dev' || Date.now() - checkedAt < 60000) return;
    checkedAt = Date.now();
    try {
      const res = await fetch('./index.html', { cache: 'no-store' });
      const text = await res.text();
      const m = /app\.js\?v=([\w.-]+)/.exec(text);
      if (m && m[1] !== VERSION && !ui.panel && !ui.open && !busy() && !Object.keys(store.outbox).length) location.reload();
    } catch {}
  }

  if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }

  // test hook (harmless in production)
  window.__routine = {
    store, ui, sync, render, stateNow, version: VERSION,
    async idle() { for (let i = 0; i < 200 && (syncing || syncQueued); i++) await new Promise(r => setTimeout(r, 50)); },
  };

  render(true);
  if (auth) sync();
})();
