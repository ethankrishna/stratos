'use strict';
// School schedule: which class is on now and how long is left.
// A JavaScript port of the School Schedule app's engine (school_schedule/core.py), using the
// same data format, so Stratos and the app always agree on the letter day and bell times.
const fs = require('fs');
const os = require('os');
const path = require('path');

const PALETTE = ['#4F8EF7', '#E5534B', '#3FB950', '#D29922', '#A371F7', '#F778BA',
  '#39C5CF', '#F0883E', '#8B949E', '#2EA043', '#BC8CFF', '#FF7B72'];

// The School Schedule app's data file on this computer, if it's installed.
function appDataFile() {
  let base;
  if (process.platform === 'win32') base = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  else if (process.platform === 'darwin') base = path.join(os.homedir(), 'Library', 'Application Support');
  else base = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return path.join(base, 'school-schedule', 'data.json');
}

const hm = (h, m = 0) => h * 60 + m;
const t = (s) => { const [h, m] = s.split(':').map(Number); return hm(h, m); };

// Wilton High School bell times per rotation day (A-D): the same table the School Schedule
// app uses. Each row is [block, start, end, part?]; a row's position is its class slot.
const WILTON_ROWS = {
  A: [['3', '08:20', '09:46'], ['1', '09:53', '11:19'], ['7', '11:26', '13:22'], ['5', '13:29', '14:55']],
  B: [['2', '08:20', '09:03', '1/2'], ['2', '09:03', '09:46', '2/2'], ['4', '09:53', '11:19'],
    ['6', '11:26', '13:22'], ['8', '13:29', '14:55']],
  C: [['1', '08:20', '09:46'], ['3', '09:53', '11:19'], ['5', '11:26', '13:22'], ['7', '13:29', '14:55']],
  D: [['4', '08:20', '09:46'], ['2', '09:53', '10:36', '1/2'], ['2', '10:36', '11:19', '2/2'],
    ['8', '11:26', '13:22'], ['6', '13:29', '14:55']],
};
// Advisory is every Thursday, whatever the letter: the four blocks get shorter and Advisory
// sits after the second. Split blocks ("1/2", "2/2") are cut in half.
const WILTON_ADV_TIMES = [['08:20', '09:39'], ['09:46', '11:05'], ['11:44', '13:29'], ['13:36', '14:55']];
const WILTON_ADV = ['11:12', '11:37'];
const WILTON_ADV_WEEKDAY = 3; // Thursday (Monday = 0)
function wiltonAdvisory(rows) {
  const out = [];
  let pos = -1;
  let prevBlock = null;
  rows.forEach((r, i) => {
    if (!(r[3] === '2/2' && r[0] === prevBlock)) pos++;
    prevBlock = r[0];
    if (pos === 2 && !out.some((p) => p.kind === 'advisory')) out.push({ name: 'Advisory', start: t(WILTON_ADV[0]), end: t(WILTON_ADV[1]), kind: 'advisory' });
    const [s0, e0] = WILTON_ADV_TIMES[Math.min(pos, 3)].map(t);
    const mid = Math.round((s0 + e0) / 2);
    const p = { name: `Block ${r[0]}`, start: r[3] === '2/2' ? mid : s0, end: r[3] === '1/2' ? mid : e0, kind: 'class', slot: i + 1 };
    if (r[3]) p.part = r[3];
    out.push(p);
  });
  return out;
}

// Shortened days at WHS end at 12:35. The district calendar gives only the dismissal time,
// so the four blocks are spread evenly (7 minutes between); split blocks are cut in half.
const WILTON_SHORT_TIMES = [['08:20', '09:18'], ['09:25', '10:24'], ['10:31', '11:29'], ['11:36', '12:35']];
function wiltonShort(rows) {
  let pos = -1;
  let prevBlock = null;
  return rows.map((r, i) => {
    if (!(r[3] === '2/2' && r[0] === prevBlock)) pos++;
    prevBlock = r[0];
    const [s0, e0] = WILTON_SHORT_TIMES[Math.min(pos, 3)].map(t);
    const mid = Math.round((s0 + e0) / 2);
    const p = { name: `Block ${r[0]}`, start: r[3] === '2/2' ? mid : s0, end: r[3] === '1/2' ? mid : e0, kind: 'class', slot: i + 1 };
    if (r[3]) p.part = r[3];
    return p;
  });
}

// WHS lunch waves (semester 1, 2026-27). Lunch happens inside the long third block, and the
// wave depends on the department of the class you have then. The school lists only the
// departments, so the times are worked out: waves 1, 2, 4 and 5 split the block into four
// equal parts, and wave 3 runs from the middle of wave 2 to the middle of wave 4.
const WILTON_WAVES = [
  [4, /\b(10|10th|II)\b.*english|english.*\b(10|10th|II)\b|\bap\b.*(u\.?s\.?|united states|american) history|apush/i],
  [3, /support|executive function|literacy seminar|accel(erated)? reading|resource|learning (center|lab)|study skills/i],
  [1, /scien|biolog|chemi|physic|earth|environment|anatomy|astronom|forensic|marine|music|band|orchestra|chorus|choir|jazz|theat|drama|tech|engineer|computer|robot|cod(e|ing)|programming|family|consumer|culinary|foods?\b|nutrition|child dev|fashion/i],
  [4, /spanish|french|latin|chinese|mandarin|italian|german|japanese|world language|\basl\b|sign language|business|accounting|marketing|financ|entrepreneur|\blaw\b/i],
  [2, /english|literature|writing|journalism|composition|social studies|history|government|civics|economics|psycholog|sociolog|geograph|world (cultures|affairs)/i],
  [5, /\bpe\b|phys(ical)? ed|fitness|wellness|health|\bart\b|art \d|studio art|ceramic|drawing|painting|photo|sculpt|math|algebra|geometry|calculus|statistic|trig/i],
];
function guessWave(name) {
  const n = String(name || '');
  if (/^block \d+$/i.test(n.trim())) return 0;
  for (const [w, re] of WILTON_WAVES) if (re.test(n)) return w;
  return 0;
}
// The lunch inside a block [start, end) for a wave (1-5), as [start, end].
function waveTimes(start, end, wave) {
  const q = (end - start) / 4;
  const at = (x) => Math.round(start + x * q);
  if (wave === 3) return [at(1.5), at(2.5)];
  const seg = { 1: 0, 2: 1, 4: 2, 5: 3 }[wave];
  return [at(seg), at(seg + 1)];
}

// Wilton Public Schools 2026-27 calendar (approved 5.7.2026), for the high school: days with
// no school for students, WHS shortened days, and the last day.
const WPS_CALENDAR = {
  rev: 4,
  yearEnd: '2027-06-11',
  daysOff: [
    ['2026-06-12', '2026-08-24', 'Summer break'],
    ['2026-09-07', null, 'Labor Day'],
    ['2026-09-21', null, 'Yom Kippur'],
    ['2026-10-12', null, 'Columbus Day / Indigenous Peoples Day'],
    ['2026-10-13', null, 'Professional learning (no school)'],
    ['2026-11-03', null, 'Professional learning (no school)'],
    ['2026-11-25', '2026-11-27', 'Thanksgiving recess'],
    ['2026-12-24', '2027-01-01', 'Holiday recess'],
    ['2027-01-18', null, 'Martin Luther King Jr. Day'],
    ['2027-02-15', '2027-02-19', 'Winter recess'],
    ['2027-03-26', null, 'Good Friday'],
    ['2027-04-12', '2027-04-16', 'Spring recess'],
    ['2027-05-31', null, 'Memorial Day'],
  ].map(([start, end, name]) => ({ start, end: end || start, name, wps: true })),
  shortDays: ['2026-09-09', '2026-10-21', '2026-11-02', '2026-12-09', '2026-12-23', '2027-01-13', '2027-01-19', '2027-01-20', '2027-03-10', '2027-04-07', '2027-06-09', '2027-06-10', '2027-06-11'],
};

// A known letter day: the rotation runs A, B, C, D, so other dates are worked out from it
// (and can be corrected with "Today is…").
// shortcut: saved schedules keep their own rotationStep/dayMap, so only new ones get this; bump WPS_CALENDAR.rev with a migration if old ones need it.
const WILTON_DAYMAP = { '2026-12-14': 'C' };

function wilton() {
  const letters = ['A', 'B', 'C', 'D'];
  const classes = [];
  for (let i = 1; i <= 8; i++) classes.push({ key: `b${i}`, name: `Block ${i}`, colorHex: PALETTE[(i - 1) % PALETTE.length] });
  classes.push({ key: 'adv', name: 'Advisory', colorHex: '#8B949E' });
  const key = (b) => (b === 'ADV' ? 'adv' : `b${b}`);
  const schedules = {};
  const plans = [];
  letters.forEach((L, idx) => {
    const n = idx + 1;
    schedules[`regular:${n}`] = WILTON_ROWS[L].map((r, i) => {
      const p = { name: `Block ${r[0]}`, start: t(r[1]), end: t(r[2]), kind: 'class', slot: i + 1 };
      if (r[3]) p.part = r[3];
      return p;
    });
    schedules[`advisory:${n}`] = wiltonAdvisory(WILTON_ROWS[L]);
    schedules[`short:${n}`] = wiltonShort(WILTON_ROWS[L]);
    plans.push({ day: n, slots: WILTON_ROWS[L].map((r) => key(r[0])) });
  });
  schedules.regular = schedules['regular:1'].map((p) => ({ ...p }));
  schedules.short = schedules['short:1'].map((p) => ({ ...p }));
  schedules.advisory = schedules['advisory:1'].map((p) => ({ ...p }));
  const dayMap = {};
  for (const [d, l] of Object.entries(WILTON_DAYMAP)) dayMap[d] = letters.indexOf(l) + 1;
  return {
    version: 2,
    school: {
      name: 'Wilton High School', weekdays: [0, 1, 2, 3, 4], schoolDaysOnly: true,
      rotationLength: 4, rotationStep: 1, dayLabels: letters, anchorDate: '2026-12-14', anchorDay: 3,
      classPeriodCount: 5, dayMap, schedules, daysOff: WPS_CALENDAR.daysOff.map((x) => ({ ...x })), yearEnd: WPS_CALENDAR.yearEnd, advisoryEnabled: true,
      advisoryWeekday: WILTON_ADV_WEEKDAY, wiltonRev: WPS_CALENDAR.rev, advisoryClass: 'adv', shortDays: [...WPS_CALENDAR.shortDays], lunch: { enabled: true, byClass: true, minBlock: 100 },
    },
    classes,
    plans,
  };
}

// Fill in anything a data file leaves out, from the Wilton defaults.
// Wilton schedules saved before Advisory moved to Thursdays: new bell times, and the old
// Advisory slot comes out of C days (its class, if one was imported, becomes Advisory's).
function migrateWilton(d, base) {
  if (!d.school || d.school.name !== 'Wilton High School' || d.school.wiltonRev >= WPS_CALENDAR.rev) return d;
  if (d.school.wiltonRev >= 2) return addWpsCalendar(d, base);
  let advisoryClass = d.school.advisoryClass || 'adv';
  const plans = Array.isArray(d.plans) ? d.plans.map((p) => {
    if (p.day !== 3 || !Array.isArray(p.slots) || p.slots.length !== 5) return p;
    const old = p.slots[2];
    if (old && old !== 'adv' && old !== 'free') advisoryClass = old;
    return { ...p, slots: p.slots.filter((_, i) => i !== 2) };
  }) : d.plans;
  const classes = Array.isArray(d.classes) && !d.classes.some((c) => c.key === advisoryClass)
    ? [...d.classes, { key: 'adv', name: 'Advisory', colorHex: '#8B949E' }] : d.classes;
  return addWpsCalendar({
    ...d, plans, classes,
    school: { ...d.school, schedules: base.school.schedules, advisoryEnabled: true, advisoryWeekday: WILTON_ADV_WEEKDAY, wiltonRev: 2, advisoryClass },
  }, base);
}
// The district calendar's days off and shortened days, added to what's already there (your
// own days off stay), plus the shortened-day bell times.
function addWpsCalendar(d, base) {
  const have = new Set((d.school.daysOff || []).map((x) => x.start));
  const daysOff = [...(d.school.daysOff || []), ...WPS_CALENDAR.daysOff.filter((x) => !have.has(x.start))].sort((a, b) => (a.start < b.start ? -1 : 1));
  const shortDays = [...new Set([...(d.school.shortDays || []), ...WPS_CALENDAR.shortDays])].sort();
  const schedules = { ...d.school.schedules };
  for (const [k, v] of Object.entries(base.school.schedules)) if (k.startsWith('short')) schedules[k] = v;
  // Known letter days (confirmed by students) join any you've set with "Today is…".
  const dayMap = { ...base.school.dayMap, ...(d.school.dayMap || {}) };
  // Lunch waves (rev 4): on, picked per class from its department.
  const lunch = d.school.lunch?.byClass ? d.school.lunch : { ...base.school.lunch };
  return { ...d, school: { ...d.school, daysOff, shortDays, schedules, dayMap, lunch, yearEnd: d.school.yearEnd || WPS_CALENDAR.yearEnd, wiltonRev: WPS_CALENDAR.rev } };
}

function normalize(data) {
  const base = wilton();
  const d = migrateWilton(data && typeof data === 'object' ? data : {}, base);
  return {
    ...base,
    ...d,
    school: { ...base.school, ...(d.school || {}), lunch: { ...base.school.lunch, ...(d.school?.lunch || {}) } },
    classes: Array.isArray(d.classes) ? d.classes : base.classes,
    plans: Array.isArray(d.plans) ? d.plans : base.plans,
  };
}

// ---------------------------------------------------------------- dates
const iso = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const parseIso = (s) => {
  if (!s || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  const [y, m, d] = s.split('-').map(Number);
  return new Date(y, m - 1, d);
};
const addDays = (d, n) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
const dayOnly = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate());
const weekday = (d) => (d.getDay() + 6) % 7; // Monday = 0, like Python

// ---------------------------------------------------------------- engine
function isDayOff(data, d) {
  const key = iso(d);
  for (const r of data.school.daysOff || []) {
    const s = r.start;
    const e = r.end || r.start;
    if (s && e && s <= key && key <= e) return true;
  }
  return !!(data.school.yearEnd && key > data.school.yearEnd);
}

function isSchoolDay(data, d) {
  const sc = data.school;
  if (sc.schoolDaysOnly !== false && !sc.weekdays.includes(weekday(d))) return false;
  return !isDayOff(data, d);
}

function dayNumber(data, d) {
  const sc = data.school;
  const len = Math.max(1, Number(sc.rotationLength) || 1);
  if (len === 1) return 1;
  const dmap = sc.dayMap || {};
  if (dmap[iso(d)] != null) return ((Number(dmap[iso(d)]) - 1) % len + len) % len + 1;
  const anchors = Object.entries(dmap).map(([k, v]) => [parseIso(k), Number(v)]);
  anchors.push([parseIso(sc.anchorDate), Number(sc.anchorDay)]);
  const valid = anchors.filter((a) => a[0]).sort((a, b) => a[0] - b[0]);
  if (!valid.length) return 1;
  const before = valid.filter((a) => a[0] <= d);
  const [adate, aday] = before.length ? before[before.length - 1] : valid[0];
  let count = 0;
  let cur = adate;
  if (d >= adate) {
    while (cur < d && count < 5000) { if (isSchoolDay(data, cur)) count++; cur = addDays(cur, 1); }
  } else {
    while (cur > d && count > -5000) { cur = addDays(cur, -1); if (isSchoolDay(data, cur)) count--; }
  }
  const step = Number(sc.rotationStep) < 0 ? -1 : 1;
  return (((aday - 1 + step * count) % len) + len) % len + 1;
}

function dayLabel(data, n) {
  const labels = data.school.dayLabels || [];
  return n > 0 && n <= labels.length ? labels[n - 1] : String(n);
}

function dayType(data, d) {
  const sc = data.school;
  if (!isSchoolDay(data, d)) return 'off';
  if ((sc.shortDays || []).includes(iso(d))) return 'short';
  if (sc.advisoryEnabled && weekday(d) === sc.advisoryWeekday) return 'advisory';
  return 'regular';
}

const classByKey = (data, key) => data.classes.find((c) => c.key === key) || null;

// A plan may cover only some dates (from <= day < to), e.g. one per semester; an undated
// plan for the same day is the fallback.
function classForSlot(data, d, slot) {
  const dn = dayNumber(data, d);
  const key = iso(d);
  const plan = data.plans.find((p) => p.day === dn && (p.from || p.to) && (!p.from || p.from <= key) && (!p.to || key < p.to))
    || data.plans.find((p) => p.day === dn && !p.from && !p.to);
  return plan && slot > 0 && slot <= plan.slots.length ? classByKey(data, plan.slots[slot - 1]) : null;
}

// A class's lunch wave: the one you picked, else a guess from its name (0 = no lunch shown).
const lunchWave = (c) => (c.lunchWave === 'none' ? 0 : Number(c.lunchWave) >= 1 && Number(c.lunchWave) <= 5 ? Number(c.lunchWave) : guessWave(c.name));

function periodsFor(data, d) {
  const dt = dayType(data, d);
  if (dt === 'off') return [];
  const sched = data.school.schedules || {};
  const dn = dayNumber(data, d);
  const base = sched[`${dt}:${dn}`]?.length ? sched[`${dt}:${dn}`]
    : sched[dt]?.length ? sched[dt]
      : sched[`regular:${dn}`] || sched.regular || [];
  const lunch = data.school.lunch || {};
  const wavesOn = lunch.enabled && lunch.waves?.length;
  const out = [];
  for (const p of [...base].sort((a, b) => a.start - b.start)) {
    if (wavesOn && p.kind === 'lunch') continue;
    const q = { ...p, classKey: null, color: null };
    if (p.kind === 'advisory') {
      const c = classByKey(data, data.school.advisoryClass) || classByKey(data, 'adv');
      if (c) Object.assign(q, { name: c.name, classKey: c.key, color: c.colorHex, room: c.room || null, teacher: c.teacher || null });
    }
    if (p.kind === 'class' && p.slot) {
      const c = classForSlot(data, d, p.slot);
      if (c) Object.assign(q, { name: c.name, classKey: c.key, color: c.colorHex, room: c.room || null, teacher: c.teacher || null });
      // Lunch by class: the long block splits into class, lunch (your wave) and class.
      if (lunch.enabled && lunch.byClass && c && p.end - p.start >= (lunch.minBlock || 100)) {
        const wave = lunchWave(c);
        if (wave) {
          const [ls, le] = waveTimes(p.start, p.end, wave);
          const meal = { name: `Lunch (wave ${wave})`, start: ls, end: le, kind: 'lunch', classKey: null, color: '#8B949E', wave };
          if (ls > p.start) out.push({ ...q, end: ls });
          out.push(meal);
          if (le < p.end) out.push({ ...q, start: le });
          continue;
        }
      }
      if (wavesOn && p.slot === lunch.classSlot) {
        const per = lunch.wavePerDay?.length ? lunch.wavePerDay[(dn - 1) % lunch.wavePerDay.length] : 0;
        const w = lunch.waves[Math.min(per, lunch.waves.length - 1)];
        Object.assign(q, { name: `${q.name} (lunch wave ${w.name})`, start: w.start, end: w.end });
      }
    }
    out.push(q);
  }
  // "(1/2)", "(2/2)" only when one class fills both halves of a split block.
  for (const q of out) {
    if (q.part && q.classKey && out.filter((x) => x.part && x.classKey === q.classKey).length > 1) q.name = `${q.name} (${q.part})`;
    else if (q.part && !q.classKey) q.name = `${q.name} (${q.part})`;
  }
  return out.sort((a, b) => a.start - b.start);
}

function nextSchoolDay(data, d, limit = 30) {
  for (let i = 1; i <= limit; i++) { const n = addDays(d, i); if (isSchoolDay(data, n)) return n; }
  return null;
}

// What's happening right now: before / in / between / after / off.
function nowState(data, now = new Date()) {
  const d = dayOnly(now);
  const secs = now.getHours() * 3600 + now.getMinutes() * 60 + now.getSeconds();
  const ps = periodsFor(data, d);
  const slim = (p) => p && { name: p.name, start: p.start, end: p.end, kind: p.kind, color: p.color, classKey: p.classKey || null, room: p.room || null };
  const st = {
    state: 'off', current: null, next: null, seconds: 0, progress: 0,
    periods: ps.map(slim), dayLabel: ps.length ? dayLabel(data, dayNumber(data, d)) : null,
    dayType: dayType(data, d), school: data.school.name, nextDate: null, nextLabel: null, nextFirst: null, nextDayType: null,
    // Shortened days end before lunch, so there's none (when the school has lunch waves).
    noLunch: !!(data.school.lunch?.enabled && dayType(data, d) === 'short'), nextNoLunch: false,
  };
  if (ps.length) {
    if (secs < ps[0].start * 60) return { ...st, state: 'before', next: slim(ps[0]), seconds: ps[0].start * 60 - secs };
    for (let i = 0; i < ps.length; i++) {
      const p = ps[i];
      const nxt = ps[i + 1] || null;
      if (p.start * 60 <= secs && secs < p.end * 60) {
        const span = (p.end - p.start) * 60;
        return { ...st, state: 'in', current: slim(p), next: slim(nxt), seconds: p.end * 60 - secs, progress: span ? (secs - p.start * 60) / span : 1 };
      }
      if (nxt && p.end * 60 <= secs && secs < nxt.start * 60) return { ...st, state: 'between', next: slim(nxt), seconds: nxt.start * 60 - secs };
    }
    st.state = 'after';
  }
  const nd = nextSchoolDay(data, d);
  if (nd) {
    const nps = periodsFor(data, nd);
    st.nextDate = iso(nd);
    st.nextLabel = nps.length ? dayLabel(data, dayNumber(data, nd)) : null;
    st.nextFirst = slim(nps[0]) || null;
    st.nextDayType = dayType(data, nd);
    st.nextNoLunch = !!(data.school.lunch?.enabled && st.nextDayType === 'short');
  }
  return st;
}

// ---------------------------------------------------------------- PowerSchool import
// The student portal's class list: one row per course with Exp. (the blocks and days, like
// "1x-1y(A,C) 2x(B)"), Term, Course #, Course Name, Teacher, Room, Enroll and Leave dates.
// `rows` is the table's cell text, header row included when there is one.
const SLOT_RE = /([0-9]+[xy](?:-[0-9]+[xy])?|ADV|NC)\(([A-Z,\-]+)\)/g;
function expandDays(str) {
  if (/^[A-Z]-[A-Z]$/.test(str)) {
    const out = [];
    for (let c = str.charCodeAt(0); c <= str.charCodeAt(2); c++) out.push(String.fromCharCode(c));
    return out;
  }
  return str.split(',').map((x) => x.trim()).filter(Boolean);
}
function parseSlots(str) {
  const out = [];
  let m;
  SLOT_RE.lastIndex = 0;
  while ((m = SLOT_RE.exec(String(str || '')))) out.push({ key: m[1], days: expandDays(m[2]) });
  return out;
}
const mdyToIso = (str) => {
  const m = String(str || '').match(/(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  return m ? `${m[3]}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}` : null;
};
function parsePowerSchool(rows) {
  const clean = (rows || []).filter(Array.isArray).map((r) => r.map((c) => String(c ?? '').replace(/\s+/g, ' ').trim()));
  // Column positions from the header when there is one, else PowerSchool's usual order.
  let col = { exp: 0, term: 1, code: 2, title: 3, teacher: 4, room: 5, start: 6, end: 7 };
  const head = clean.find((r) => r.some((c) => /^exp/i.test(c)) && r.some((c) => /course/i.test(c)));
  if (head) {
    const find = (re, dflt) => { const i = head.findIndex((c) => re.test(c)); return i >= 0 ? i : dflt; };
    col = {
      exp: find(/^exp/i, 0), term: find(/^term/i, 1), code: find(/course\s*(#|no|num|code)/i, 2), title: find(/course\s*name|^course$|description/i, 3),
      teacher: find(/teacher/i, 4), room: find(/room/i, 5), start: find(/enroll|start/i, 6), end: find(/leave|end|drop/i, 7),
    };
  }
  const courses = [];
  for (const r of clean) {
    if (r === head) continue;
    const slots = parseSlots(r[col.exp]);
    const title = (r[col.title] || '').replace(/\s*(Email|Details about).*$/i, '').trim();
    if (!slots.length || !title) continue;
    // Teacher cells often read "Last, First" plus an email link label.
    const teacher = (r[col.teacher] || '').replace(/\s*Email.*$/i, '').replace(/^(.+?),\s*(.+)$/, '$2 $1').trim();
    courses.push({
      slots, title: title.slice(0, 60), term: r[col.term] || '', code: (r[col.code] || '').slice(0, 20),
      teacher: teacher.slice(0, 60), room: (r[col.room] || '').slice(0, 20),
      start: mdyToIso(r[col.start]), end: mdyToIso(r[col.end]),
    });
  }
  return courses;
}

// Which Exp. key each bell-schedule row is, for the Wilton rotation ("1x-1y", "2x", "ADV").
function rowKey(r) {
  if (r[0] === 'ADV') return 'ADV';
  if (r[3] === '1/2') return `${r[0]}x`;
  if (r[3] === '2/2') return `${r[0]}y`;
  return `${r[0]}x-${r[0]}y`;
}
const covers = (slotKey, row) => {
  if (slotKey === row) return true;
  const m = slotKey.match(/^(\d+)x-(\d+)y$/);
  return !!m && m[1] === m[2] && (row === `${m[1]}x` || row === `${m[1]}y`);
};
// A tidy class name: "AP Chemistry (Honors) 2" stays, school codes in brackets go.
const tidy = (t) => t.replace(/\s*\[[^\]]*\]\s*/g, ' ').replace(/\s{2,}/g, ' ').trim();

// Builds Stratos' schedule data from the imported courses: one class per course (named,
// colored, with teacher and room) and a plan per stretch of dates where the same courses meet
// (one per semester, usually). Bell times and the letter-day rotation stay as they are.
// PowerSchool's class table as it looked, kept so you can check the import against it.
function keepTable(rows) {
  const clean = (rows || []).filter(Array.isArray).slice(0, 80).map((r) => r.slice(0, 14).map((c) => String(c ?? '')
    .replace(/\s+/g, ' ').replace(/\s*(Email|Details about)\b.*$/i, '').trim().slice(0, 120)));
  const used = clean.length ? clean[0].map((_, i) => clean.some((r) => r[i])) : [];
  return clean.map((r) => r.filter((_, i) => used[i])).filter((r) => r.some(Boolean));
}

// A fresh schedule from PowerSchool: the old classes go, only what PowerSchool lists stays
// (one class per course name, so five "Study Hall" rows are one Study Hall).
function fromCourses(courses, current, rows) {
  const base = normalize(current);
  const letters = ['A', 'B', 'C', 'D'];
  const classes = [];
  const byName = new Map();
  for (const c of courses) {
    const name = tidy(c.title).slice(0, 40);
    const nk = name.toLowerCase();
    let cls = byName.get(nk);
    if (!cls) {
      const id = `c-${nk.replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 30) || classes.length}`;
      cls = { key: id, name, colorHex: PALETTE[classes.length % PALETTE.length], teacher: c.teacher || '', room: c.room || '', imported: true };
      byName.set(nk, cls);
      classes.push(cls);
    } else {
      // Same name, different teacher or room (like study halls): don't show one that's wrong.
      if (cls.teacher !== (c.teacher || '')) cls.teacher = '';
      if (cls.room !== (c.room || '')) cls.room = '';
    }
    c.key = cls.key;
  }
  // Date stretches: split at every enroll/leave date.
  const cuts = [...new Set(courses.flatMap((c) => [c.start, c.end]).filter(Boolean))].sort();
  const spans = [];
  if (cuts.length < 2) spans.push({ from: null, to: null });
  else for (let i = 0; i < cuts.length - 1; i++) spans.push({ from: cuts[i], to: cuts[i + 1] });
  const active = (c, day) => (!c.start || c.start <= day) && (!c.end || day < c.end);
  const planFor = (day) => letters.map((L, idx) => ({
    day: idx + 1,
    slots: WILTON_ROWS[L].map((r) => {
      const rk = rowKey(r);
      const hit = courses.find((c) => (day == null || active(c, day)) && c.slots.some((sl) => sl.days.includes(L) && covers(sl.key, rk)));
      return hit ? hit.key : (r[0] === 'ADV' ? 'adv' : 'free');
    }),
  }));
  const plans = [];
  let prev = null;
  for (const sp of spans) {
    const p = planFor(sp.from);
    const sig = JSON.stringify(p);
    if (prev && prev.sig === sig) { prev.to = sp.to; prev.items.forEach((x) => { x.to = sp.to; }); continue; }
    const items = p.map((x) => ({ ...x, from: sp.from, to: sp.to }));
    plans.push(...items);
    prev = { sig, to: sp.to, items };
  }
  // Undated fallback: whatever meets today, or the first stretch.
  const today = iso(new Date());
  const span = spans.find((x) => (!x.from || x.from <= today) && (!x.to || today < x.to)) || spans[0];
  plans.push(...planFor(span.from));
  // Slots no course fills: a free period. Advisory (Thursdays) is the course PowerSchool
  // lists for ADV, or a plain Advisory.
  const usedKeys = new Set(plans.flatMap((p) => p.slots));
  if (usedKeys.has('free')) classes.push({ key: 'free', name: 'Free', colorHex: '#6E7681' });
  const advCourse = courses.find((c) => c.slots.some((sl) => sl.key === 'ADV'));
  if (!advCourse) classes.push({ key: 'adv', name: 'Advisory', colorHex: '#8B949E' });
  return { ...base, school: { ...base.school, advisoryClass: advCourse ? advCourse.key : 'adv' }, classes, plans, imported: { at: new Date().toISOString(), from: 'PowerSchool', courses: courses.length, table: keepTable(rows) } };
}

// Schools Stratos knows: their PowerSchool site and the page with the class list.
const PRESETS = {
  wilton: { name: 'Wilton High School', powerschool: 'wilton.powerschool.com', schedule: '/guardian/myschedule.html', schoology: 'wilton.schoology.com' },
};

module.exports = { guessWave, lunchWave, WILTON_REV: WPS_CALENDAR.rev, periodsFor, PRESETS, parsePowerSchool, fromCourses, appDataFile, wilton, normalize, nowState, dayNumber, dayLabel, isSchoolDay, iso, PALETTE };
