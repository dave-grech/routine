/* Day-plan engine: pure functions, no DOM. Loaded by index.html and by the tests.
 *
 * Every timing number here is a rule of thumb, not medical evidence. Wake windows
 * and nap lengths come from common sleep-consultant schedules for a child about
 * 12 months old. Clock limits (latest nap end, bedtime window) win over wake
 * windows, so a late morning cannot push bedtime later and later.
 * All instants are epoch milliseconds; clock settings are "HH:MM" local times.
 */
(function (root) {
  'use strict';

  const MIN = 60000;
  const HOUR = 60 * MIN;

  const DEFAULTS = Object.freeze({
    targetWake: '07:00',   // start-of-day target, used until a morning wake is logged
    nightBefore: '06:00',  // wakes before this are treated as night wakings
    napCount: 2,
    ww: [180, 195, 225],   // two naps: awake before nap 1, before nap 2, before bed (min)
    napLen: [75, 75],      // two naps: planned length of each (min)
    wwOne: [300, 270],     // one nap: awake before the nap, before bed (min)
    napLenOne: 120,        // one nap: planned length (min)
    nap1Earliest: '08:30', // first nap never planned before this, even after an early wake
    latestNapEnd: '15:30', // naps finish by this time
    napMax: 120,           // one nap never longer than this (min)
    daySleepMax: 180,      // day sleep never more than this in total (min)
    minNap: 30,            // a planned nap shorter than this is dropped (min)
    compressMax: 30,       // a late nap may start up to this much earlier to fit (min)
    shortNap: 45,          // a nap under this counts as short (min)
    shortBy: 30,           // ...or one this much shorter than planned (min)
    shortNapCut: 20,       // after a short nap the next wake window is this much shorter (min)
    bedUsual: '19:15',
    bedEarliest: '18:00',
    bedLatest: '19:45',
    bedMaxShift: 45,       // bedtime moves at most this much earlier than usual in one day (min)
    lowSleep: [120, 90],   // day sleep under these totals (min)...
    lowShift: [30, 45],    // ...brings bedtime this much earlier (min)
    routineLen: 30,        // bedtime routine starts this long before bedtime (min)
    windowHalf: 15,        // suggested times show as a window of +/- this (min)
    showMeals: true,
  });
  const RESETTLE = 20 * MIN; // back asleep within this of waking: still the same nap
  const MISTAP = 3 * MIN;    // a finished sleep shorter than this is left out of the plan

  // Saved settings come from either phone through the server, so every value is checked
  // against the type of its default; anything odd falls back to the default.
  const HM = /^([01]?\d|2[0-3]):[0-5]\d$/;
  function minutes(v, d) { const n = Number(v); return Number.isFinite(n) && n >= 0 && n <= 720 ? Math.round(n) : d; }
  function settingsOf(s) {
    const out = Object.assign({}, DEFAULTS);
    if (s && typeof s === 'object') {
      for (const k of Object.keys(DEFAULTS)) {
        const v = s[k], d = DEFAULTS[k];
        if (v === undefined || v === null || v === '') continue;
        if (Array.isArray(d)) out[k] = d.map((x, i) => minutes(Array.isArray(v) ? v[i] : undefined, x));
        else if (typeof d === 'string') out[k] = typeof v === 'string' && HM.test(v) ? v : d;
        else if (typeof d === 'boolean') out[k] = typeof v === 'boolean' ? v : d;
        else out[k] = minutes(v, d);
      }
    }
    out.napCount = Number(out.napCount) === 1 ? 1 : 2;
    return out;
  }

  /** The instant at local clock time hm ("HH:MM") on the local date of ref. */
  function clock(ref, hm) {
    const d = new Date(ref);
    const [h, m] = String(hm).split(':').map(Number);
    return new Date(d.getFullYear(), d.getMonth(), d.getDate(), h || 0, m || 0).getTime();
  }

  function pad(n) { return String(n).padStart(2, '0'); }

  /** Local calendar date of an instant, "YYYY-MM-DD". */
  function dayKey(ms) {
    const d = new Date(ms);
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
  }

  /** A night belongs to the evening it started on (a 00:30 bedtime still counts as the evening before). */
  function nightKey(startMs) { return dayKey(startMs - 12 * HOUR); }

  function clamp(v, lo, hi) { return Math.min(hi, Math.max(lo, v)); }

  /**
   * Plan one day from the morning wake.
   * o.settings  saved settings (missing keys fall back to DEFAULTS)
   * o.wake      instant of the morning wake, or null (then targetWake is used, provisional)
   * o.naps      this day's logged naps [{id, start, end|null}]
   * o.now       current instant
   */
  function planDay(o) {
    const s = settingsOf(o.settings);
    const now = o.now;
    const provisional = o.wake == null;
    const wake = provisional ? clock(now, s.targetWake) : o.wake;
    const two = s.napCount === 2;
    const ww = two ? s.ww : s.wwOne;
    const lens = two ? s.napLen : [s.napLenOne];
    const n = lens.length;
    const limit = clock(wake, s.latestNapEnd);
    const half = s.windowHalf * MIN;
    const notes = [];

    const logged = (o.naps || [])
      .filter(x => x && x.start != null && x.start >= wake - 5 * MIN)
      .sort((a, b) => a.start - b.start);
    // Group logged sleeps into naps. Back asleep within RESETTLE of waking is the same nap;
    // a sleep of a minute or two is a mis-tap; in one-nap mode a doze under minNap is a catnap
    // that counts toward day sleep but does not use up the nap.
    const extras = [];
    const groups = [];
    for (const x of logged) {
      if (x.end != null && x.end - x.start < MISTAP) { extras.push({ id: x.id, start: x.start, end: x.end, kind: 'mistap' }); continue; }
      const g = groups[groups.length - 1];
      const gLast = g && g.parts[g.parts.length - 1];
      if (gLast && gLast.end != null && x.start - gLast.end <= RESETTLE) g.parts.push(x);
      else groups.push({ parts: [x] });
    }
    const actual = [];
    let catnapMs = 0; // one-nap mode: dozes before the nap push it a little later
    for (const g of groups) {
      const running = g.parts[g.parts.length - 1].end == null;
      const slept = g.parts.reduce((a, x) => a + (x.end == null ? 0 : x.end - x.start), 0);
      if (!two && !running && slept < s.minNap * MIN && actual.length < n) {
        for (const x of g.parts) extras.push({ id: x.id, start: x.start, end: x.end, kind: 'catnap' });
        catnapMs += slept;
        continue;
      }
      actual.push(g);
    }

    const naps = [];
    let prevEnd = wake;
    let prevShort = false;
    let deficit = 0; // minutes a short nap fell under its plan, offered to the next nap
    let daySleep = catnapMs;
    let stop = false;

    for (let i = 0; i < Math.max(n, actual.length); i++) {
      const a = actual[i];
      const remaining = Math.max(0, s.daySleepMax * MIN - daySleep);
      const plannedLen = Math.min(((lens[i] != null ? lens[i] : s.minNap) + (i > 0 ? deficit : 0)) * MIN, s.napMax * MIN, remaining);

      if (a) {
        const parts = a.parts;
        const lastPart = parts[parts.length - 1];
        const running = lastPart.end == null;
        const before = parts.slice(0, -1).reduce((t, x) => t + (x.end - x.start), 0);
        let end;
        let wakeBy = null;
        if (running) {
          const cap = Math.min(limit, lastPart.start + s.napMax * MIN - before, lastPart.start + remaining - before);
          wakeBy = Math.max(lastPart.start, cap);
          end = Math.max(now, Math.min(lastPart.start + plannedLen - before, wakeBy));
        } else {
          end = lastPart.end;
        }
        const dur = Math.max(0, before + end - lastPart.start); // time asleep, breaks left out
        daySleep += dur;
        const short = !running && (dur < s.shortNap * MIN || dur <= plannedLen - s.shortBy * MIN);
        naps.push({
          i, id: parts[0].id, ids: parts.map(x => x.id), parts: parts.map(x => ({ id: x.id, start: x.start, end: x.end })),
          start: parts[0].start, end, slept: dur, status: running ? 'running' : 'done', actual: true,
          wakeBy, pastWakeBy: running && wakeBy != null && now > wakeBy, short,
        });
        deficit = short ? Math.max(0, Math.round((plannedLen - dur) / MIN)) : 0;
        prevShort = short;
        prevEnd = end;
        continue;
      }

      if (i >= n) break;
      if (stop) { naps.push({ i, status: 'skipped', reason: 'late' }); continue; }

      const wwi = (ww[i] - (prevShort ? s.shortNapCut : 0)) * MIN;
      let ideal = prevEnd + wwi + (i === 0 ? catnapMs : 0);
      if (i === 0) ideal = Math.max(ideal, clock(wake, s.nap1Earliest));

      if (plannedLen < s.minNap * MIN) {
        naps.push({ i, status: 'skipped', reason: 'enough' });
        stop = true;
        continue;
      }

      let start = Math.max(ideal, now);
      let note = null;
      if (start + plannedLen > limit) {
        // It would run past the latest nap end: start up to compressMax earlier so it keeps
        // its length, and only drop it when even a short nap no longer fits.
        const s2 = Math.max(ideal - s.compressMax * MIN, now, limit - plannedLen);
        if (s2 + s.minNap * MIN <= limit) {
          if (s2 < start) note = 'earlier';
          start = s2;
        } else {
          naps.push({ i, status: 'skipped', reason: 'late' });
          stop = true;
          continue;
        }
      }
      const end = Math.min(start + plannedLen, limit);
      const dur = end - start;
      const windowStart = start - half;
      naps.push({
        i, start, end, slept: dur, status: 'planned', actual: false, ideal, note,
        window: [windowStart, start + half],
        open: now >= windowStart,
        overdue: now > ideal + half,
        cut: end < start + plannedLen, // shortened by the latest nap end
        short: dur < s.shortNap * MIN,
      });
      daySleep += dur;
      deficit = 0;
      prevShort = dur < s.shortNap * MIN;
      prevEnd = end;
    }

    // Bedtime: wake window after the last nap, kept inside the bedtime window.
    const done = naps.filter(x => x.status !== 'skipped');
    const last = done[done.length - 1];
    const lastEnd = last ? last.end : wake;
    const lastShort = !!(last && last.short && last.status !== 'running');
    const raw = lastEnd + (ww[n] - (lastShort ? s.shortNapCut : 0)) * MIN;
    const usual = clock(wake, s.bedUsual);
    const lo = Math.max(clock(wake, s.bedEarliest), usual - s.bedMaxShift * MIN);
    const hi = Math.max(lo, clock(wake, s.bedLatest));
    let bed = clamp(raw, lo, hi);
    let reason = raw < lo ? 'early-limit' : raw > hi ? 'late-limit' : 'window';
    // The two "day sleep under X" rules, smallest threshold first, whichever order they were typed in.
    const rule = [0, 1].map(k => [s.lowSleep[k], s.lowShift[k]]).sort((x, y) => x[0] - y[0]).find(r => daySleep < r[0] * MIN);
    const shift = rule ? rule[1] : 0;
    if (shift) {
      const shifted = Math.max(lo, usual - shift * MIN);
      if (shifted < bed) { bed = shifted; reason = 'low-day-sleep'; }
    }
    const lastWindow = bed - lastEnd;
    if (last && lastWindow > (ww[n] + 60) * MIN) {
      const catnapBy = Math.min(clock(wake, '16:30'), bed - 3 * HOUR);
      if (now < catnapBy - s.minNap * MIN && daySleep < s.daySleepMax * MIN) notes.push({ kind: 'long-afternoon', catnapBy });
    }
    if (naps.some(x => x.status === 'skipped' && x.reason === 'late')) notes.push({ kind: 'nap-skipped' });

    const routineAt = bed - s.routineLen * MIN;
    const items = s.showMeals ? meals({ s, wake, naps: done, bed, routineAt, two }) : [];

    return {
      wake, provisional, naps, daySleep,
      bed: { at: bed, raw, reason, shift, routineAt, window: [Math.max(lo, bed - half), Math.min(hi, bed + half)] },
      lastWindow, items, notes, extras,
    };
  }

  /** Suggested feeds and meals, placed around the sleeps (feeds on waking, not as the way she falls asleep). */
  function meals({ s, wake, naps, bed, routineAt, two }) {
    const items = [];
    const at = (t, kind, label, note) => items.push({ kind, at: t, label, note: note || null });
    at(wake, 'feed', 'Milk feed', 'On waking');
    const breakfast = wake + 30 * MIN;
    at(breakfast, 'meal', 'Breakfast');
    const n1 = naps[0];
    const n2 = naps[1];
    let lunch;
    let snackAt = null, snackNote = null, lateSnack = false;
    if (two || !n1) {
      if (n1) at(n1.end, 'feed', 'Milk feed', 'After the nap');
      const after = n1 ? n1.end : breakfast + 3 * HOUR;
      lunch = Math.max(after + 30 * MIN, clock(wake, '11:30'));
      if (n2) lunch = Math.min(lunch, n2.start - 60 * MIN);
      lunch = Math.max(lunch, after + 15 * MIN);
      at(lunch, 'meal', 'Lunch');
      if (n2) { snackAt = n2.end; snackNote = 'With a milk feed, after the nap'; }
      else if (n1) lateSnack = true;
    } else if (breakfast + 150 * MIN > n1.start - 30 * MIN) {
      // One early nap: lunch after it.
      at(n1.end, 'feed', 'Milk feed', 'After the nap');
      lunch = n1.end + 30 * MIN;
      at(lunch, 'meal', 'Lunch');
      lateSnack = true;
    } else {
      // One nap around midday: snack mid-morning, lunch before the nap.
      const snack = breakfast + 135 * MIN;
      if (snack < n1.start - 75 * MIN) at(snack, 'meal', 'Snack');
      lunch = Math.max(breakfast + 150 * MIN, n1.start - 45 * MIN);
      at(lunch, 'meal', 'Lunch');
      snackAt = n1.end; snackNote = 'With a milk feed, after the nap';
    }
    const lastEnd = naps.length ? naps[naps.length - 1].end : lunch;
    let dinner = Math.max(bed - 105 * MIN, lastEnd + 60 * MIN);
    dinner = Math.min(dinner, routineAt - 15 * MIN);
    if (lateSnack) {
      // Afternoon snack: at least 2 h after lunch and 1.5 h before dinner, or none.
      const t = Math.min(Math.max(lunch + 120 * MIN, clock(wake, '15:00')), dinner - 90 * MIN);
      if (t >= lunch + 120 * MIN) snackAt = t;
    }
    if (snackAt != null) at(snackAt, 'meal', 'Snack', snackNote);
    at(dinner, 'meal', 'Dinner');
    return items.sort((a, b) => a.at - b.at);
  }

  /** Figures for one night: {start, end} plus its wakings [{start, end, helped}] and feeds. */
  function nightStats(night, wakings, feeds) {
    if (!night || night.start == null || night.end == null || night.partial) return null;
    const ws = (wakings || [])
      .filter(w => w.start >= night.start && w.start < night.end)
      .sort((a, b) => a.start - b.start);
    let awake = 0;
    let cursor = night.start;
    let longest = 0;
    for (let k = 0; k < ws.length; k++) {
      const w = ws[k];
      const nextStart = k + 1 < ws.length ? ws[k + 1].start : night.end;
      // An open waking counts at most 30 min and ends at the next one; overlapping wakings
      // (both phones logged the same one) count once.
      const wEnd = Math.min(w.end != null ? w.end : Math.min(w.start + 30 * MIN, nextStart), night.end);
      if (w.start > cursor) longest = Math.max(longest, w.start - cursor);
      awake += Math.max(0, wEnd - Math.max(w.start, cursor));
      cursor = Math.max(cursor, wEnd);
    }
    longest = Math.max(longest, night.end - cursor);
    const breastAtWakings = ws.filter(w => Array.isArray(w.helped) && w.helped.some(h => /^breast/.test(h))).length;
    const otherFeeds = (feeds || []).filter(f => f.start > night.start && f.start < night.end).length;
    return {
      key: nightKey(night.start),
      start: night.start,
      end: night.end,
      wakings: ws.length,
      awakeMin: Math.round(awake / MIN),
      longestMin: Math.round(longest / MIN),
      sleepMin: Math.round((night.end - night.start - awake) / MIN),
      feeds: breastAtWakings + otherFeeds,
      fell: night.fell || null,
    };
  }

  function mean(xs) { return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null; }

  /** Averages over a list of nightStats results (nulls skipped). Bedtime is minutes after noon. */
  function summarize(nights) {
    const ns = nights.filter(Boolean);
    const bedMin = ns.map(x => {
      const d = new Date(x.start);
      let m = d.getHours() * 60 + d.getMinutes() - 12 * 60;
      if (m < 0) m += 24 * 60;
      return m;
    });
    return {
      nights: ns.length,
      wakings: mean(ns.map(x => x.wakings)),
      longestMin: mean(ns.map(x => x.longestMin)),
      awakeMin: mean(ns.map(x => x.awakeMin)),
      sleepMin: mean(ns.map(x => x.sleepMin)),
      feeds: mean(ns.map(x => x.feeds)),
      bedMin: mean(bedMin),
      cotAwake: ns.filter(x => x.fell === 'cot').length,
    };
  }

  const Engine = { DEFAULTS, settingsOf, clock, dayKey, nightKey, planDay, nightStats, summarize, MIN, HOUR };
  if (typeof module === 'object' && module.exports) module.exports = Engine;
  else root.Engine = Engine;
})(typeof self !== 'undefined' ? self : this);
