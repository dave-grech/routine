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

  function settingsOf(s) {
    const out = Object.assign({}, DEFAULTS);
    if (s && typeof s === 'object') {
      for (const k of Object.keys(DEFAULTS)) {
        if (s[k] !== undefined && s[k] !== null && s[k] !== '') out[k] = s[k];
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

    const actual = (o.naps || [])
      .filter(x => x && x.start != null && x.start >= wake - 5 * MIN)
      .sort((a, b) => a.start - b.start);

    const naps = [];
    let prevEnd = wake;
    let prevShort = false;
    let deficit = 0; // minutes a short nap fell under its plan, offered to the next nap
    let daySleep = 0;
    let stop = false;

    for (let i = 0; i < Math.max(n, actual.length); i++) {
      const a = actual[i];
      const remaining = Math.max(0, s.daySleepMax * MIN - daySleep);
      const plannedLen = Math.min(((lens[i] != null ? lens[i] : s.minNap) + (i > 0 ? deficit : 0)) * MIN, s.napMax * MIN, remaining);

      if (a) {
        const running = a.end == null;
        let end;
        let wakeBy = null;
        if (running) {
          const cap = Math.min(limit, a.start + s.napMax * MIN, a.start + remaining);
          wakeBy = cap;
          end = Math.max(now, Math.min(a.start + plannedLen, cap));
        } else {
          end = a.end;
        }
        const dur = Math.max(0, end - a.start);
        daySleep += dur;
        const short = !running && (dur < s.shortNap * MIN || dur <= plannedLen - s.shortBy * MIN);
        naps.push({
          i, id: a.id, start: a.start, end, status: running ? 'running' : 'done', actual: true,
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
      let ideal = prevEnd + wwi;
      if (i === 0) ideal = Math.max(ideal, clock(wake, s.nap1Earliest));

      if (plannedLen < s.minNap * MIN) {
        naps.push({ i, status: 'skipped', reason: 'enough' });
        stop = true;
        continue;
      }

      let start = Math.max(ideal, now);
      let note = null;
      if (start + s.minNap * MIN > limit) {
        // Too late to fit before the latest nap end: start earlier, within limits.
        const earliest = Math.max(ideal - s.compressMax * MIN, now);
        const s2 = Math.max(earliest, limit - plannedLen);
        if (s2 + s.minNap * MIN <= limit) {
          start = s2;
          note = 'earlier';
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
        i, start, end, status: 'planned', actual: false, ideal, note,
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
    const shift = daySleep < s.lowSleep[1] * MIN ? s.lowShift[1] : daySleep < s.lowSleep[0] * MIN ? s.lowShift[0] : 0;
    if (shift) {
      const shifted = Math.max(lo, usual - shift * MIN);
      if (shifted < bed) { bed = shifted; reason = 'low-day-sleep'; }
    }
    const lastWindow = bed - lastEnd;
    if (last && lastWindow > (ww[n] + 60) * MIN) {
      const catnapBy = Math.min(clock(wake, '16:30'), bed - 3 * HOUR);
      notes.push({ kind: 'long-afternoon', catnapBy });
    }
    if (naps.some(x => x.status === 'skipped' && x.reason === 'late')) notes.push({ kind: 'nap-skipped' });

    const routineAt = bed - s.routineLen * MIN;
    const items = s.showMeals ? meals({ s, wake, naps: done, bed, routineAt, two }) : [];

    return {
      wake, provisional, naps, daySleep,
      bed: { at: bed, raw, reason, shift, routineAt, window: [bed - half, bed + half] },
      lastWindow, items, notes,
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
    if (two || !n1) {
      if (n1) at(n1.end, 'feed', 'Milk feed', 'After the nap');
      const after = n1 ? n1.end : breakfast + 3 * HOUR;
      lunch = Math.max(after + 30 * MIN, clock(wake, '11:30'));
      if (n2) lunch = Math.min(lunch, n2.start - 60 * MIN);
      lunch = Math.max(lunch, after + 15 * MIN);
      at(lunch, 'meal', 'Lunch');
      if (n2) at(n2.end, 'meal', 'Snack', 'With a milk feed, after the nap');
      else if (n1) at(Math.max(lunch + 150 * MIN, clock(wake, '15:00')), 'meal', 'Snack');
    } else {
      // One nap around midday: snack mid-morning, lunch before the nap.
      const snack = breakfast + 135 * MIN;
      if (snack < n1.start - 75 * MIN) at(snack, 'meal', 'Snack');
      lunch = Math.max(breakfast + 150 * MIN, n1.start - 45 * MIN);
      at(lunch, 'meal', 'Lunch');
      at(n1.end, 'meal', 'Snack', 'With a milk feed, after the nap');
    }
    const lastEnd = naps.length ? naps[naps.length - 1].end : lunch;
    let dinner = Math.max(bed - 105 * MIN, lastEnd + 60 * MIN);
    dinner = Math.min(dinner, routineAt - 15 * MIN);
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
      const wEnd = Math.min(w.end != null ? w.end : Math.min(w.start + 30 * MIN, nextStart), nextStart, night.end);
      longest = Math.max(longest, w.start - cursor);
      awake += Math.max(0, wEnd - w.start);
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
