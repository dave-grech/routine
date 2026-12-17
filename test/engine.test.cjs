// Run: TZ=Europe/Malta node test/engine.test.cjs
const assert = require('node:assert/strict');
const E = require('../engine.js');

const D = '2026-12-17';
const t = (hm, day = D) => new Date(`${day}T${hm}:00`).getTime();
const hm = ms => { const d = new Date(ms); return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0'); };
let passed = 0;
function test(name, fn) {
  try { fn(); passed++; } catch (e) { console.error('FAIL', name); throw e; }
}
const plan = (o) => E.planDay(Object.assign({ settings: {}, naps: [] }, o));
const napTimes = p => p.naps.map(n => n.status === 'skipped' ? 'skip' : `${hm(n.start)}-${hm(n.end)}`);

test('ordinary 07:00 wake', () => {
  const p = plan({ wake: t('07:00'), now: t('07:05') });
  assert.deepEqual(napTimes(p), ['10:00-11:15', '14:30-15:30']);
  assert.equal(hm(p.bed.at), '19:15');
  assert.equal(hm(p.bed.routineAt), '18:45');
  assert.equal(p.daySleep / E.MIN, 135);
  assert.equal(p.naps[1].cut, true, 'nap 2 is cut by the 15:30 limit');
  assert.equal(p.provisional, false);
});

test('the parents\' example: planned 10:00 for 75 min, she slept 10:00-10:45', () => {
  const p = plan({ wake: t('07:00'), now: t('10:50'), naps: [{ id: 'a', start: t('10:00'), end: t('10:45') }] });
  assert.equal(p.naps[0].short, true, '45 min is 30 min under plan, so it counts as short');
  // next window 195-20 = 175 min, nap 2 gets the 30 min it missed (75+30=105) but must end by 15:30
  assert.deepEqual(napTimes(p), ['10:00-10:45', '13:40-15:25']);
  assert.equal(hm(p.bed.at), '19:10');
});

test('very short nap 1 (25 min)', () => {
  const p = plan({ wake: t('07:00'), now: t('10:30'), naps: [{ start: t('10:00'), end: t('10:25') }] });
  // 175 min later = 13:20, length 75+50 = 125 -> capped at napMax 120 -> 15:20
  assert.deepEqual(napTimes(p), ['10:00-10:25', '13:20-15:20']);
  assert.ok(p.daySleep <= 180 * E.MIN);
});

test('late wake 08:00 squeezes nap 2 to finish by 15:30', () => {
  const p = plan({ wake: t('08:00'), now: t('08:05') });
  assert.deepEqual(napTimes(p), ['11:00-12:15', '15:00-15:30']);
  assert.equal(p.naps[1].note, 'earlier');
  // last nap short -> window 205 -> raw 18:55; day sleep 105 < 120 -> bedtime no later than 18:45
  assert.equal(hm(p.bed.at), '18:45');
  assert.equal(p.bed.reason, 'low-day-sleep');
});

test('very late wake 09:00 drops nap 2 and brings bedtime earlier, never more than 45 min', () => {
  const p = plan({ wake: t('09:00'), now: t('09:05') });
  assert.deepEqual(napTimes(p), ['12:00-13:15', 'skip']);
  assert.equal(hm(p.bed.at), '18:30');
  assert.ok(p.notes.some(n => n.kind === 'nap-skipped'));
  assert.ok(p.notes.some(n => n.kind === 'long-afternoon'));
  const note = p.notes.find(n => n.kind === 'long-afternoon');
  assert.equal(hm(note.catnapBy), '15:30', 'a catnap ends at least 3 h before bed');
});

test('early wake 05:15 keeps nap 1 at or after 08:30', () => {
  const p = plan({ wake: t('05:15'), now: t('05:20') });
  assert.equal(hm(p.naps[0].start), '08:30');
  assert.ok(p.bed.at >= t('18:30'));
});

test('no wake logged: provisional plan from the target wake', () => {
  const p = plan({ wake: null, now: t('06:30') });
  assert.equal(p.provisional, true);
  assert.equal(hm(p.wake), '07:00');
});

test('nap 1 overdue: re-plans from now', () => {
  const p = plan({ wake: t('07:00'), now: t('10:40') });
  assert.equal(p.naps[0].overdue, true);
  assert.equal(hm(p.naps[0].start), '10:40');
  assert.deepEqual(napTimes(p), ['10:40-11:55', '14:40-15:30']);
});

test('running nap past the latest nap end flags wake-by', () => {
  const p = plan({ wake: t('07:00'), now: t('15:40'), naps: [
    { start: t('10:00'), end: t('11:15') }, { start: t('14:45'), end: null },
  ] });
  assert.equal(p.naps[1].status, 'running');
  assert.equal(hm(p.naps[1].wakeBy), '15:30');
  assert.equal(p.naps[1].pastWakeBy, true);
  assert.equal(hm(p.naps[1].end), '15:40');
});

test('running nap expected to end at its planned length', () => {
  const p = plan({ wake: t('07:00'), now: t('10:30'), naps: [{ start: t('10:00'), end: null }] });
  assert.equal(hm(p.naps[0].end), '11:15');
  assert.equal(p.naps[0].pastWakeBy, false);
});

test('long nap 1 limits nap 2 through the day-sleep cap', () => {
  const p = plan({ wake: t('07:00'), now: t('12:00'), naps: [{ start: t('09:45'), end: t('11:45') }] });
  // 180 - 120 = 60 min left; nap 2 at 15:00 -> must end 15:30, 30 min
  assert.deepEqual(napTimes(p), ['09:45-11:45', '15:00-15:30']);
});

test('day sleep already at the cap drops nap 2', () => {
  const p = plan({ wake: t('07:00'), now: t('12:00'), naps: [{ start: t('09:30'), end: t('12:30') }] });
  assert.equal(p.naps[1].status, 'skipped');
  assert.equal(p.naps[1].reason, 'enough');
});

test('three logged naps are all shown', () => {
  const p = plan({ wake: t('06:30'), now: t('16:30'), naps: [
    { start: t('09:00'), end: t('09:40') }, { start: t('12:30'), end: t('13:30') }, { start: t('15:45'), end: t('16:05') },
  ] });
  assert.equal(p.naps.length, 3);
  assert.ok(p.naps.every(n => n.actual));
});

test('one-nap mode', () => {
  const p = plan({ wake: t('07:00'), now: t('07:05'), settings: { napCount: 1 } });
  assert.deepEqual(napTimes(p), ['12:00-14:00']);
  assert.equal(hm(p.bed.at), '18:30');
  const labels = p.items.map(i => `${hm(i.at)} ${i.label}`);
  assert.ok(labels.includes('11:15 Lunch'), labels.join(', '));
});

test('bedtime never drifts past the window', () => {
  const p = plan({ wake: t('07:00'), now: t('16:00'), naps: [
    { start: t('10:30'), end: t('12:00') }, { start: t('15:00'), end: t('16:15') },
  ] });
  assert.equal(hm(p.bed.at), '19:45');
  assert.equal(p.bed.reason, 'late-limit');
});

test('meals for an ordinary day', () => {
  const p = plan({ wake: t('07:00'), now: t('07:05') });
  const labels = p.items.map(i => `${hm(i.at)} ${i.label}`);
  assert.deepEqual(labels, ['07:00 Milk feed', '07:30 Breakfast', '11:15 Milk feed', '11:45 Lunch', '15:30 Snack', '17:30 Dinner']);
});

test('meals off', () => {
  const p = plan({ wake: t('07:00'), now: t('07:05'), settings: { showMeals: false } });
  assert.equal(p.items.length, 0);
});

test('settings fall back to defaults; strings accepted for napCount', () => {
  const s = E.settingsOf({ napCount: '1', bedUsual: '', foo: 1 });
  assert.equal(s.napCount, 1);
  assert.equal(s.bedUsual, '19:15');
  assert.equal(s.foo, undefined);
});

test('night stats', () => {
  const night = { start: t('19:10'), end: t('06:40', '2026-12-18'), fell: 'fed' };
  const w = [
    { start: t('21:10'), end: t('21:25'), helped: ['breastL'] },
    { start: t('23:30'), end: t('23:40'), helped: ['cuddle'] },
    { start: t('02:00', '2026-12-18'), end: t('02:20', '2026-12-18'), helped: ['breastR'] },
  ];
  const s = E.nightStats(night, w, []);
  assert.equal(s.key, '2026-12-17');
  assert.equal(s.wakings, 3);
  assert.equal(s.awakeMin, 45);
  assert.equal(s.longestMin, 260); // 02:20 -> 06:40
  assert.equal(s.feeds, 2);
  assert.equal(s.sleepMin, 690 - 45);
});

test('night stats: waking with no end counts 30 min at most', () => {
  const night = { start: t('19:00'), end: t('06:00', '2026-12-18') };
  const s = E.nightStats(night, [{ start: t('22:00'), end: null }], []);
  assert.equal(s.awakeMin, 30);
});

test('partial or open nights give no stats', () => {
  assert.equal(E.nightStats({ start: t('19:00'), end: null }, []), null);
  assert.equal(E.nightStats({ start: t('19:00'), end: t('07:00', '2026-12-18'), partial: true }, []), null);
});

test('night key: after-midnight bedtime counts as the evening before', () => {
  assert.equal(E.nightKey(t('00:30', '2026-12-18')), '2026-12-17');
  assert.equal(E.nightKey(t('19:00')), '2026-12-17');
});

test('summary averages', () => {
  const a = { start: t('19:00'), wakings: 4, longestMin: 120, awakeMin: 40, sleepMin: 600, feeds: 3, fell: 'fed' };
  const b = { start: t('19:30'), wakings: 2, longestMin: 240, awakeMin: 20, sleepMin: 640, feeds: 1, fell: 'cot' };
  const s = E.summarize([a, null, b]);
  assert.equal(s.nights, 2);
  assert.equal(s.wakings, 3);
  assert.equal(s.bedMin, 7 * 60 + 15);
  assert.equal(s.cotAwake, 1);
});

test('clock works across the spring daylight-saving change (Malta, 29 Mar 2026)', () => {
  const wake = new Date('2026-03-29T07:00:00').getTime();
  const p = plan({ wake, now: wake + 5 * E.MIN });
  assert.equal(hm(p.bed.at), '19:15');
  assert.equal(hm(p.naps[0].start), '10:00');
});

console.log(`engine: ${passed} tests passed`);
