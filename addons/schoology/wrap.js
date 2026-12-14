// Stratos' look for Schoology: the page stays Schoology's own (every material, folder and
// assignment it shows is still there); theme.css restyles it, put in by Stratos before the
// page draws. This adds what CSS can't do:
//  - your classes as a sidebar, and a dock (grades, calendar, messages, notifications,
//    search on Ctrl+K) in place of Schoology's top bar
//  - on the home page: the class you're in first, and classes you can hide
//  - on a class: its menu folded into one dropdown, and your grades beside the materials
//  - "What if": try scores and see what you need for the grade you want
//  - any box Schoology still paints white (or text it paints dark) is evened out
// It only reads from Schoology (same-origin, with the login you already have).
'use strict';
(() => {
  const bridge = window.stratosClasses;
  if (!bridge || window.__stratosSc) { document.documentElement.classList.add('sx-ready'); return; }
  window.__stratosSc = true;
  const H = document.documentElement;
  H.classList.add('stratos-sc');
  const P = location.pathname;
  // Shown once Stratos' look is in place (the page is kept blank until then).
  const ready = () => requestAnimationFrame(() => H.classList.add('sx-ready'));
  if (/^\/(login|register|logout|api)\b/.test(P) || !document.getElementById('body')) { ready(); return; }
  const page = /^\/(home)?\/?$/.test(P) || /^\/home\/(course-dashboard|recent-activity)/.test(P) ? 'home'
    : /^\/course\/\d+/.test(P) ? 'course' : /^\/grades\//.test(P) ? 'grades' : /^\/calendar/.test(P) ? 'calendar' : 'other';
  H.classList.add(`sx-${page}`);
  const courseId = (/^\/course\/(\d+)/.exec(P) || [])[1] || null;

  // ------------------------------------------------------------ little helpers
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => [...r.querySelectorAll(s)];
  const h = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
  // Icons are fixed strings written here, never page text.
  const I = {
    home: '<path d="M4 11l8-7 8 7v8a1 1 0 0 1-1 1h-4v-6h-6v6H5a1 1 0 0 1-1-1z"/>',
    book: '<path d="M5 4h10a3 3 0 0 1 3 3v13H8a3 3 0 0 1-3-3z"/><path d="M5 17a3 3 0 0 1 3-3h10"/>',
    chart: '<path d="M5 20V10M12 20V4M19 20v-7"/>',
    cal: '<rect x="4" y="5" width="16" height="15" rx="3"/><path d="M4 10h16M9 3v4M15 3v4"/>',
    search: '<circle cx="11" cy="11" r="6.5"/><path d="M20 20l-4-4"/>',
    msg: '<path d="M5 5h14a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H10l-5 4V6a1 1 0 0 1 1-1z"/>',
    bell: '<path d="M6 16V11a6 6 0 0 1 12 0v5l2 2H4z"/><path d="M10 21h4"/>',
    down: '<path d="M7 10l5 5 5-5"/>',
    eye: '<path d="M2 12s3.5-6.5 10-6.5S22 12 22 12s-3.5 6.5-10 6.5S2 12 2 12z"/><circle cx="12" cy="12" r="2.8"/>',
    eyeOff: '<path d="M3 3l18 18M10.6 6.1A9.9 9.9 0 0 1 12 6c6.5 0 10 6 10 6a17 17 0 0 1-3.2 3.9M6.4 7.4C3.6 9.2 2 12 2 12s3.5 6 10 6a9.6 9.6 0 0 0 4.2-.9"/>',
    menu: '<path d="M4 7h16M4 12h16M4 17h10"/>',
    spark: '<path d="M12 3v4M12 17v4M3 12h4M17 12h4M6 6l2.5 2.5M15.5 15.5L18 18M6 18l2.5-2.5M15.5 8.5L18 6"/>',
    x: '<path d="M6 6l12 12M18 6L6 18"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
    folder: '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>',
  };
  const icon = (n) => { const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg'); s.setAttribute('viewBox', '0 0 24 24'); s.setAttribute('class', 'sx-i'); s.innerHTML = I[n]; return s; };
  const go = (u) => { location.href = u; };
  const safeUrl = (u) => { try { const x = new URL(u, location.origin); return x.origin === location.origin ? x.href : null; } catch { return null; } };
  const pct = (x) => (x == null || !isFinite(x) ? '–' : `${Math.round(x * 10) / 10}%`);
  const letter = (x) => (x == null ? '' : x >= 93 ? 'A' : x >= 90 ? 'A-' : x >= 87 ? 'B+' : x >= 83 ? 'B' : x >= 80 ? 'B-' : x >= 77 ? 'C+' : x >= 73 ? 'C' : x >= 70 ? 'C-' : x >= 67 ? 'D+' : x >= 60 ? 'D' : 'F');
  const tone = (x) => (x == null ? '' : x >= 90 ? 'g' : x >= 80 ? 'b' : x >= 70 ? 'y' : 'r');

  // Reads, kept a few minutes in this tab so moving around doesn't ask Schoology again.
  async function cached(key, ms, fn) {
    try { const c = JSON.parse(sessionStorage.getItem(`sx:${key}`) || 'null'); if (c && Date.now() - c.at < ms) return c.v; } catch { /* storage blocked */ }
    const v = await fn();
    try { sessionStorage.setItem(`sx:${key}`, JSON.stringify({ at: Date.now(), v })); } catch { /* full */ }
    return v;
  }
  let lastCall = 0;
  async function get(url) {
    // Schoology turns away quick bursts (429): space calls out a little, and try again.
    for (let i = 0; i < 3; i++) {
      const wait = Math.max(0, lastCall + 220 - Date.now());
      lastCall = Date.now() + wait;
      if (wait) await new Promise((r) => setTimeout(r, wait));
      const r = await fetch(url, { credentials: 'include', headers: { Accept: 'application/json' } });
      if (r.status === 429) { await new Promise((res) => setTimeout(res, 1200 * (i + 1))); continue; }
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return r.json();
    }
    throw new Error('busy');
  }
  const api = (p) => get(`/v1/${p}`);

  // Your classes, with their pictures (what Schoology's own Courses menu shows).
  const courses = () => cached('courses', 10 * 60e3, async () => {
    const j = await get('/iapi2/site-navigation/courses');
    return (j?.data?.courses || []).map((c) => ({
      id: String(c.nid || ''), title: String(c.courseTitle || ''), section: String(c.sectionTitle || ''),
      pic: typeof c.logoImgSrc === 'string' && /^https:\/\//.test(c.logoImgSrc) ? c.logoImgSrc : '',
    })).filter((c) => /^\d+$/.test(c.id));
  });
  let stateP = null;
  const state = (fresh) => (fresh || !stateP ? (stateP = bridge.state().catch(() => null)) : stateP);
  bridge.onChange(() => { stateP = null; });

  // ------------------------------------------------------------ grades
  const me = () => cached('me', 60 * 60e3, async () => String((await api('app-user-info')).api_uid || ''));
  // One class: categories (with weights), every assignment with your score, and what
  // Schoology shows as your grade.
  const classGrades = (sid) => cached(`g${sid}`, 5 * 60e3, async () => {
    const uid = await me();
    const g = await api(`users/${uid}/grades?section_id=${sid}`);
    const sec = (g.section || [])[0] || {};
    const cats = await api(`sections/${sid}/grading_categories`).then((j) => j.grading_category || []).catch(() => sec.grading_category || []);
    const asg = await api(`sections/${sid}/assignments?limit=200`).then((j) => j.assignment || []).catch(() => []);
    const info = new Map(asg.map((a) => [String(a.id), a]));
    const items = [];
    for (const per of sec.period || []) {
      for (const a of per.assignment || []) {
        const id = String(a.assignment_id || '');
        const x = info.get(id) || {};
        items.push({
          id, title: String(x.title || 'Assignment'), cat: String(a.category_id || x.grading_category || ''),
          grade: a.grade === '' || a.grade == null ? null : Number(a.grade), max: Number(a.max_points ?? x.max_points ?? 0),
          excused: Number(a.exception) === 1, missing: Number(a.exception) === 3,
          when: Number(a.timestamp) * 1000 || (x.due ? Date.parse(String(x.due).replace(' ', 'T')) : 0) || 0,
          url: x.web_url || `/assignment/${id}`,
        });
      }
    }
    const fin = (sec.final_grade || []).map((f) => Number(f.grade)).filter((v) => isFinite(v) && v > 0);
    return {
      cats: cats.map((c) => ({ id: String(c.id), title: String(c.title || 'Category'), weight: Number(c.weight) || 0 })),
      items, shown: fin.length ? fin[fin.length - 1] : null,
    };
  });
  // The class grade from scores: weighted by category when the class has weights (categories
  // with nothing graded yet don't count), otherwise total points.
  function calc(cats, items) {
    const by = new Map();
    for (const it of items) {
      if (it.excused || it.grade == null || !isFinite(it.grade)) continue;
      if (!(it.max > 0) && !(it.grade > 0)) continue;
      const c = by.get(it.cat) || { got: 0, max: 0 };
      c.got += it.grade; c.max += Math.max(0, it.max) || 0;
      by.set(it.cat, c);
    }
    if (cats.some((c) => c.weight > 0)) {
      let w = 0, s = 0;
      for (const c of cats) { const x = by.get(c.id); if (!x || !(x.max > 0) || !(c.weight > 0)) continue; w += c.weight; s += c.weight * (x.got / x.max); }
      return w ? (s / w) * 100 : null;
    }
    let got = 0, max = 0;
    for (const x of by.values()) { got += x.got; max += x.max; }
    return max ? (got / max) * 100 : null;
  }
  // Score needed on one more assignment (out of max, in cat) for the class to reach goal %.
  function need(cats, items, cat, max, goal) {
    const at = (g) => calc(cats, [...items, { cat, grade: g, max }]);
    const lo = at(0), hi = at(max);
    if (lo == null || hi == null) return null;
    if (lo >= goal) return { x: 0, ok: true };
    if (hi === lo) return { x: Infinity };
    return { x: ((goal - lo) / (hi - lo)) * max };
  }

  // ------------------------------------------------------------ What if
  let wiOpen = null;
  async function whatIf(sid, title) {
    if (wiOpen) wiOpen.remove();
    const back = h('div', 'sx-modal-back');
    const box = h('div', 'sx-modal sx-wi');
    back.append(box);
    const close = () => { back.classList.add('out'); setTimeout(() => back.remove(), 160); if (wiOpen === back) wiOpen = null; };
    back.addEventListener('mousedown', (e) => { if (e.target === back) close(); });
    wiOpen = back;
    const top = h('div', 'sx-wi-top');
    const ttl = h('div', 'sx-wi-title'); ttl.append(h('b', '', 'What if'), h('span', '', title || 'This class'));
    const x = h('button', 'sx-icon-btn'); x.append(icon('x')); x.onclick = close; x.title = 'Close';
    top.append(ttl, x);
    const body = h('div', 'sx-wi-body', 'Getting your grades…');
    box.append(top, body);
    document.body.append(back);
    const esc = (e) => { if (e.key === 'Escape' && wiOpen === back) { close(); document.removeEventListener('keydown', esc); } };
    document.addEventListener('keydown', esc);
    let data;
    try { data = await classGrades(sid); } catch { body.textContent = "Couldn't get your grades from Schoology right now."; return; }
    const { cats } = data;
    const base = data.items.map((i) => ({ ...i }));
    let rows = base.map((i) => ({ ...i, orig: i.grade }));
    let extra = [];
    let goal = 90;
    const real = calc(cats, base);
    // Schoology may round or drop scores in ways that aren't in the data: start from the grade
    // it shows and move it by what your changes do.
    const shift = data.shown != null && real != null ? data.shown - real : 0;
    const shown = (v) => (v == null ? null : Math.max(0, v + shift));

    body.replaceChildren();
    const head = h('div', 'sx-wi-head');
    const now = h('div', 'sx-wi-now');
    const nowV = h('strong', ''); now.append(h('small', '', 'Now'), nowV);
    const then = h('div', 'sx-wi-then');
    const thenV = h('strong', ''); then.append(h('small', '', 'What if'), thenV);
    head.append(now, h('div', 'sx-wi-arrow', '→'), then);

    // What do I need?
    const needBox = h('div', 'sx-wi-need');
    const goals = h('div', 'sx-seg');
    const goalIn = h('input', 'sx-num'); goalIn.type = 'number'; goalIn.min = 0; goalIn.max = 120; goalIn.value = goal; goalIn.title = 'Goal (%)';
    for (const [l, v] of [['A', 90], ['A (93)', 93], ['B', 80], ['C', 70]]) {
      const b = h('button', v === goal ? 'on' : '', l);
      b.onclick = () => { goal = v; goalIn.value = v; $$('button', goals).forEach((n) => n.classList.toggle('on', n === b)); draw(); };
      goals.append(b);
    }
    goalIn.oninput = () => { goal = Number(goalIn.value) || 0; $$('button', goals).forEach((n) => n.classList.remove('on')); draw(); };
    const nRow = h('div', 'sx-wi-nrow');
    const catSel = h('select', 'sx-sel');
    for (const c of cats.length ? cats : [{ id: '', title: 'Assignment', weight: 0 }]) { const o = h('option', '', c.weight ? `${c.title} (${c.weight}%)` : c.title); o.value = c.id; catSel.append(o); }
    const maxIn = h('input', 'sx-num'); maxIn.type = 'number'; maxIn.min = 1; maxIn.value = 100;
    const ans = h('div', 'sx-wi-ans');
    catSel.onchange = () => draw();
    maxIn.oninput = () => draw();
    nRow.append(h('span', '', 'Next'), catSel, h('span', '', 'out of'), maxIn);
    const gRow = h('div', 'sx-wi-grow');
    gRow.append(h('span', '', 'Goal'), goals, goalIn, h('span', '', '%'));
    needBox.append(h('div', 'sx-wi-sub', 'What do I need?'), gRow, nRow, ans);

    // Your scores, to change
    const list = h('div', 'sx-wi-list');
    const addB = h('button', 'sx-btn ghost'); addB.append(icon('plus'), h('span', '', 'Add a score'));
    addB.onclick = () => { extra.push({ id: `x${Date.now()}`, title: 'New', cat: catSel.value, grade: 9, max: 10, added: true }); drawList(); draw(); };
    const reset = h('button', 'sx-btn ghost', 'Reset');
    reset.onclick = () => { rows = base.map((i) => ({ ...i, orig: i.grade })); extra = []; drawList(); draw(); };
    const tools = h('div', 'sx-wi-tools'); tools.append(h('div', 'sx-wi-sub', 'Try scores'), addB, reset);
    body.append(head, needBox, tools, list);

    function scoreRow(r, removable) {
      const n = h('div', `sx-wi-row${r.grade !== r.orig && !r.added ? ' changed' : ''}${r.added ? ' added' : ''}`);
      const t = h('div', 't');
      if (r.added) {
        const sel = catSel.cloneNode(true); sel.value = r.cat; sel.onchange = () => { r.cat = sel.value; draw(); };
        t.append(sel);
      } else {
        t.append(h('span', '', r.title));
        if (r.missing) t.append(h('em', 'miss', 'Missing'));
        if (r.excused) t.append(h('em', '', 'Excused'));
      }
      const g = h('input', 'sx-num'); g.type = 'number'; g.step = 'any'; g.placeholder = '–'; g.value = r.grade == null ? '' : r.grade;
      g.oninput = () => { r.grade = g.value === '' ? null : Number(g.value); n.classList.toggle('changed', !r.added && r.grade !== r.orig); draw(); };
      const m = h('input', 'sx-num'); m.type = 'number'; m.step = 'any'; m.value = r.max; m.disabled = !r.added;
      m.oninput = () => { r.max = Number(m.value) || 0; draw(); };
      n.append(t, g, h('span', 'of', '/'), m);
      if (removable) { const rm = h('button', 'sx-icon-btn'); rm.append(icon('x')); rm.title = 'Remove'; rm.onclick = () => { extra = extra.filter((e) => e !== r); drawList(); draw(); }; n.append(rm); }
      return n;
    }
    function drawList() {
      list.replaceChildren();
      for (const r of extra) list.append(scoreRow(r, true));
      const groups = cats.length ? cats : [{ id: '', title: '', weight: 0 }];
      const known = new Set(groups.map((c) => c.id));
      for (const c of groups) {
        const rs = rows.filter((r) => (cats.length ? r.cat === c.id || (!known.has(r.cat) && c === groups[groups.length - 1]) : true));
        if (!rs.length) continue;
        if (c.title) list.append(h('div', 'sx-wi-cat', c.weight ? `${c.title} · ${c.weight}%` : c.title));
        rs.sort((a, b) => b.when - a.when).forEach((r) => list.append(scoreRow(r, false)));
      }
      if (!rows.length && !extra.length) list.append(h('div', 'sx-empty', 'Nothing graded here yet.'));
    }
    function draw() {
      const cur = shown(real);
      const v = shown(calc(cats, [...rows, ...extra]));
      nowV.textContent = `${pct(cur)} ${letter(cur)}`; now.className = `sx-wi-now ${tone(cur)}`;
      thenV.textContent = `${pct(v)} ${letter(v)}`; then.className = `sx-wi-then ${tone(v)}`;
      const max = Number(maxIn.value) || 0;
      const r = max > 0 ? need(cats, [...rows, ...extra], catSel.value, max, goal - shift) : null;
      ans.className = 'sx-wi-ans';
      if (!r) ans.textContent = '';
      else if (r.ok) { ans.textContent = `You're there already: even a 0 keeps you at ${goal}%.`; ans.classList.add('g'); }
      else if (!isFinite(r.x) || r.x > max * 1.5) { ans.textContent = `Not reachable with one ${max}-point score.`; ans.classList.add('r'); }
      else {
        const sc = Math.ceil(r.x * 10) / 10;
        ans.textContent = `You need ${sc} / ${max} (${Math.round((sc / max) * 100)}%)${sc > max ? ': more than full marks' : ''}.`;
        ans.classList.add(sc > max ? 'r' : sc / max > 0.9 ? 'y' : 'g');
      }
    }
    drawList(); draw();
  }

  // ------------------------------------------------------------ the sidebar and the dock
  // Your classes down the left (you at the bottom); Grades, Calendar, Messages,
  // Notifications and Search in a dock at the bottom. Schoology's own top bar is hidden.
  function buildNav() {
    if (document.getElementById('sx-side')) return;
    const side = h('aside', ''); side.id = 'sx-side';
    // "Classes": a label in the sidebar; on a phone-sized window, the button that opens them.
    const top = h('button', 'sx-side-top');
    top.append(icon('book'), h('span', '', 'Classes'), icon('down'));
    top.onclick = (e) => { e.stopPropagation(); side.classList.toggle('open'); };
    document.addEventListener('mousedown', (e) => { if (!side.contains(e.target)) side.classList.remove('open'); });
    const scroll = h('div', 'sx-side-scroll', '');
    const foot = h('div', 'sx-side-foot');
    const you = h('button', 'sx-you'); you.title = 'You';
    const av = headerAvatar();
    const sq = h('span', 'sq');
    if (av) { const im = h('img'); im.src = av; im.alt = ''; sq.append(im); }
    const nm = headerName();
    you.append(sq);
    if (nm) you.append(h('span', 'nm', nm));
    you.append(icon('down'));
    you.onclick = (e) => { e.stopPropagation(); toggleMe(you); };
    foot.append(you);
    side.append(top, scroll, foot);
    document.body.append(side);
    fillSide(scroll).catch(() => {});
    bridge.onChange(() => fillSide(scroll).catch(() => {}));

    const dock = h('nav', ''); dock.id = 'sx-dock';
    const item = (name, ic, href, on) => { const a = h(href ? 'a' : 'button', `sx-dk${on ? ' on' : ''}`); if (href) a.href = href; a.title = name; a.append(icon(ic)); return a; };
    const grades = item('Grades', 'chart', '/grades/grades', page === 'grades');
    const cal = item('Calendar', 'cal', '/calendar', page === 'calendar');
    const home = item('Home', 'home', '/home', page === 'home');
    const bell = item('Notifications and messages', 'bell');
    bell.onclick = (e) => { e.stopPropagation(); proxy('notif', bell).then((pop) => pop && messagesTab(pop)); };
    const sb = item(`Search (${/Mac/.test(navigator.platform) ? '⌘K' : 'Ctrl K'})`, 'search');
    sb.onclick = () => palette();
    dock.append(home, grades, cal, bell, h('i', 'sep'), sb);
    document.body.append(dock);
    syncBadges(bell);
  }
  async function fillSide(scroll) {
    const [list, st] = await Promise.all([courses(), state()]);
    const cards = st?.cards || [];
    const hidden = new Set(cards.filter((c) => c.hidden).map((c) => c.id));
    const color = new Map(cards.filter((c) => c.cls?.color).map((c) => [c.id, c.cls.color]));
    const nowId = cards.find((c) => c.now)?.id;
    const nextId = cards.find((c) => c.next)?.id;
    const rank = (c) => (c.id === nowId ? 0 : c.id === nextId ? 1 : 2);
    const row = (c) => {
      const a = h('a', `sx-cls${c.id === courseId ? ' on' : ''}${hidden.has(c.id) ? ' hid' : ''}`);
      a.href = `/course/${c.id}/materials`;
      a.title = c.section ? `${c.title} · ${c.section}` : c.title;
      const pic = h('span', 'pic');
      pic.style.setProperty('--sx-c', color.get(c.id) || 'var(--sx-accent)');
      if (c.pic) { const im = h('img'); im.src = c.pic; im.alt = ''; im.onerror = () => im.remove(); pic.append(im); }
      const t = h('span', 'tt'); t.append(h('b', '', c.title));
      if (c.section) t.append(h('small', '', c.section));
      a.append(pic, t);
      if (c.id === nowId) a.append(h('em', 'now', 'Now'));
      else if (c.id === nextId) a.append(h('em', 'next', 'Next'));
      return a;
    };
    const shown = list.filter((c) => !hidden.has(c.id)).sort((a, b) => rank(a) - rank(b));
    const hid = list.filter((c) => hidden.has(c.id));
    const keep = scroll.scrollTop;
    scroll.replaceChildren(...shown.map(row));
    if (hid.length) {
      const d = h('details', 'sx-hid');
      d.append(h('summary', '', `Hidden · ${hid.length}`), ...hid.map(row));
      scroll.append(d);
    }
    if (!list.length) scroll.append(h('div', 'sx-empty', 'No classes.'));
    scroll.scrollTop = keep;
    scroll.querySelector('.sx-cls.on')?.scrollIntoView({ block: 'nearest' });
  }

  // Schoology's own header stays on the page (hidden): its notifications and account menus
  // still work, opened from the new buttons.
  const hdr = () => $('#header header') || $('#header') || $('.sx-hdr');
  // Whatever Schoology draws as a bar across the top: hidden (its menus still open).
  function hideTopBar() {
    for (const el of $$('body > *, #body > *, header, [role="banner"]')) {
      if (el.id === 'body' || el.id === 'sx-side' || el.id === 'sx-dock' || el.classList.contains('sx-hdr') || el.closest('#sx-side, #sx-dock, .sx-hdr')) continue;
      const r = el.getBoundingClientRect();
      if (r.top <= 4 && r.height >= 28 && r.height <= 150 && r.width >= innerWidth * 0.6 && el.querySelector('a, button')) el.classList.add('sx-hdr');
    }
  }
  function headerBtn(kind) {
    const root = hdr();
    if (!root) return null;
    const by = (re) => $$('button, a, [role="button"]', root).find((b) => re.test(`${b.getAttribute('aria-label') || ''} ${b.getAttribute('title') || ''} ${b.className || ''} ${b.getAttribute('href') || ''}`));
    if (kind === 'notif') return by(/notif/i);
    if (kind === 'msg') return by(/message/i);
    if (kind === 'me') return by(/account|profile|user[-_ ]?menu|avatar/i) || $$('button', root).filter((b) => b.querySelector('img')).pop() || null;
    return null;
  }
  function headerAvatar() {
    const b = headerBtn('me');
    const img = b && b.querySelector('img');
    return img && /^https:\/\//.test(img.src) ? img.src : '';
  }
  function headerName() {
    const b = headerBtn('me');
    const t = b && [...b.querySelectorAll('span, div')].map((x) => (x.children.length ? '' : x.textContent.trim())).find((x) => x && x.length < 40 && !/^\d+$/.test(x));
    return t || '';
  }
  // Click Schoology's own button, then move the menu it opens to just above ours.
  async function proxy(kind, from) {
    const b = headerBtn(kind);
    if (!b) return null;
    H.classList.add('sx-hdr-pop');
    const root = hdr();
    const before = new Set($$('*', root));
    b.click();
    const off = (e) => { if (!e.target.closest('#header, .sx-hdr, .sx-hdr-moved') && !from.contains(e.target)) { H.classList.remove('sx-hdr-pop'); document.removeEventListener('mousedown', off, true); } };
    setTimeout(() => document.addEventListener('mousedown', off, true), 0);
    for (let i = 0; i < 25; i++) {
      await new Promise((r) => setTimeout(r, 80));
      const pop = $$('[role="dialog"], [role="menu"], [role="tablist"], [class*="opover"], [class*="ropdown-menu"], [class*="ropdownMenu"]', root)
        .filter((el) => !before.has(el) || el.getClientRects().length)
        .map((el) => { let p = el; while (p.parentElement && p.parentElement !== root && getComputedStyle(p).position === 'static') p = p.parentElement; return p; })
        .find((p) => p !== root && p.getBoundingClientRect().height > 40);
      if (!pop) continue;
      const r = from.getBoundingClientRect();
      pop.classList.add('sx-hdr-moved');
      Object.assign(pop.style, { position: 'fixed', top: 'auto', right: 'auto', bottom: `${Math.round(innerHeight - r.top + 12)}px`, left: `${Math.round(Math.min(Math.max(12, r.left + r.width / 2 - 190), innerWidth - 392))}px`, transform: 'none', maxHeight: `${Math.round(r.top - 70)}px` });
      return pop;
    }
    return null;
  }
  // Messages, as one more tab next to Schoology's Notifications and Requests.
  async function messagesTab(pop) {
    const tl = $('[role="tablist"]', pop);
    if (!tl || $('.sx-msgtab', tl)) return;
    const tabs = $$('[role="tab"]', tl);
    const last = tabs[tabs.length - 1];
    if (!last) return;
    const t = last.cloneNode(false);
    t.removeAttribute('id'); t.removeAttribute('aria-controls');
    t.classList.add('sx-msgtab');
    t.setAttribute('aria-selected', 'false');
    t.textContent = 'Messages';
    tl.append(t);
    // the panel area: what sits beside the tab list in the popup
    let area = tl;
    while (area.parentElement && area.parentElement !== pop.parentElement && area.parentElement.children.length < 2) area = area.parentElement;
    const host = area.parentElement;
    let panel = null;
    const hidden = [];
    const show = () => {
      for (const el of [...host.children]) if (el !== area && !el.classList.contains('sx-msgs')) { hidden.push([el, el.style.display]); el.style.display = 'none'; }
      tabs.forEach((x) => x.classList.add('sx-off'));
      t.setAttribute('aria-selected', 'true'); t.classList.add('sx-on');
      if (!panel) { panel = msgPanel(); host.append(panel); }
    };
    const hide = () => {
      for (const [el, d] of hidden.splice(0)) el.style.display = d;
      tabs.forEach((x) => x.classList.remove('sx-off'));
      t.setAttribute('aria-selected', 'false'); t.classList.remove('sx-on');
      panel?.remove(); panel = null;
    };
    t.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); show(); }, true);
    tabs.forEach((x) => x.addEventListener('click', hide, true));
  }
  function msgPanel() {
    const box = h('div', 'sx-msgs', 'Getting your messages…');
    (async () => {
      const j = await api('messages/inbox?limit=12');
      const list = (j.message || []).slice(0, 12);
      const names = new Map();
      for (const id of [...new Set(list.map((m) => String(m.author_id || '')))].filter(Boolean).slice(0, 12)) {
        try { names.set(id, await cached(`u${id}`, 60 * 60e3, async () => { const u = await api(`users/${id}`); return String(u.name_display || `${u.name_first || ''} ${u.name_last || ''}`).trim(); })); } catch { /* no name */ }
      }
      box.replaceChildren();
      if (!list.length) box.append(h('div', 'sx-empty', 'No messages.'));
      for (const m of list) {
        const a = h('a', `sx-msg${m.message_status === 'unread' ? ' unread' : ''}`);
        a.href = `/messages/view/${encodeURIComponent(m.id)}`;
        const when = Number(m.last_updated) * 1000;
        const top = h('span', 'w'); top.append(h('b', '', names.get(String(m.author_id)) || 'Message'), h('small', '', when ? new Date(when).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) : ''));
        a.append(top, h('span', 's', String(m.subject || '(no subject)')));
        box.append(a);
      }
      const all = h('a', 'sx-msg-all', 'All messages'); all.href = '/messages';
      box.append(all);
    })().catch(() => { box.textContent = "Couldn't get your messages right now."; const all = h('a', 'sx-msg-all', 'Open messages'); all.href = '/messages'; box.append(all); });
    return box;
  }
  function syncBadges(bell) {
    const num = (kind) => { const b = headerBtn(kind); const t = b && [...b.querySelectorAll('span, div')].map((x) => (x.children.length ? '' : x.textContent.trim())).find((x) => /^\d+\+?$/.test(x)); return t ? parseInt(t, 10) : 0; };
    const copy = () => {
      const n = num('notif') + num('msg');
      let badge = bell.querySelector('.sx-badge');
      if (n > 0) { if (!badge) { badge = h('i', 'sx-badge'); bell.append(badge); } badge.textContent = n > 99 ? '99+' : String(n); } else badge?.remove();
    };
    copy();
    const root = hdr();
    if (root) new MutationObserver(() => { clearTimeout(copy.t); copy.t = setTimeout(copy, 200); }).observe(root, { subtree: true, childList: true, characterData: true });
  }

  // ------------------------------------------------------------ dropdowns
  let pop = null;
  function closePop() { if (pop) { pop.el.remove(); pop.btn.classList.remove('open'); pop = null; } }
  document.addEventListener('mousedown', (e) => { if (pop && !pop.el.contains(e.target) && !pop.btn.contains(e.target)) closePop(); });
  addEventListener('keydown', (e) => { if (e.key === 'Escape') closePop(); });
  // Opens above the button (the "you" menu at the bottom of the sidebar).
  function openPop(btn, el) {
    const same = pop && pop.btn === btn;
    closePop();
    if (same) return null;
    btn.classList.add('open');
    const r = btn.getBoundingClientRect();
    el.classList.add('sx-pop', 'up');
    el.style.bottom = `${Math.round(innerHeight - r.top + 8)}px`;
    el.style.left = `${Math.round(r.left)}px`;
    el.style.minWidth = `${Math.round(r.width)}px`;
    document.body.append(el);
    pop = { el, btn };
    return el;
  }
  function toggleMe(btn) {
    const el = h('div', 'sx-menu');
    if (!openPop(btn, el)) return;
    const item = (name, fn) => { const b = h('button', '', name); b.onclick = () => { closePop(); fn(); }; el.append(b); };
    const prof = $$('a', hdr() || document).find((x) => /\/user\/\d+/.test(x.getAttribute('href') || ''));
    if (prof) item('Your profile', () => go(prof.href));
    if (headerBtn('me')) item('Account menu', () => proxy('me', btn));
    item('Home', () => go('/home'));
    el.append(h('hr'));
    item('Classic view', () => { location.hash = 'stratos-classic'; location.reload(); });
  }

  // ------------------------------------------------------------ Ctrl+K
  let pal = null;
  function palette() {
    if (pal) { pal.querySelector('input').focus(); return; }
    closePop();
    const back = h('div', 'sx-modal-back sx-pal-back');
    const box = h('div', 'sx-pal');
    const row = h('div', 'sx-pal-in');
    const q = h('input'); q.placeholder = 'Search classes, materials, pages…'; q.spellcheck = false;
    row.append(icon('search'), q, h('kbd', '', 'Esc'));
    const res = h('div', 'sx-pal-res');
    box.append(row, res); back.append(box); document.body.append(back);
    pal = back;
    const close = () => { back.classList.add('out'); setTimeout(() => back.remove(), 140); pal = null; };
    back.addEventListener('mousedown', (e) => { if (e.target === back) close(); });
    const pages = [['Home', '/home', 'home'], ['Grades', '/grades/grades', 'chart'], ['Calendar', '/calendar', 'cal'], ['Messages', '/messages', 'msg']];
    // Materials on this page (folders and items), by their names.
    const here = $$('#folder-contents-table :is(.folder-title, .item-title) a').map((a) => ({ name: a.textContent.trim(), href: a.href, ic: a.closest('.material-row-folder') ? 'folder' : 'book' })).filter((x) => x.name && safeUrl(x.href));
    let list = [];
    courses().then((c) => { list = c; draw(); }).catch(() => {});
    let items = [], sel = 0;
    function add(ic, name, sub, fn, sec) {
      if (sec && !res.querySelector(`[data-sec="${sec}"]`)) { const s = h('div', 'sx-pal-sec', sec); s.dataset.sec = sec; res.append(s); }
      const n = h('div', 'sx-pal-row'); n.append(icon(ic), h('span', 't', name)); if (sub) n.append(h('small', '', sub));
      const i = items.length; n.onmouseenter = () => pick(i); n.onclick = () => { close(); fn(); };
      items.push({ n, fn }); res.append(n);
    }
    function pick(i) { if (!items.length) return; sel = (i + items.length) % items.length; items.forEach((x, j) => x.n.classList.toggle('sel', j === sel)); items[sel].n.scrollIntoView({ block: 'nearest' }); }
    function draw() {
      const v = q.value.trim().toLowerCase();
      res.replaceChildren(); items = [];
      const m = (s) => !v || s.toLowerCase().includes(v);
      list.filter((c) => m(`${c.title} ${c.section}`)).slice(0, v ? 8 : 6).forEach((c) => add('book', c.title, c.section, () => go(`/course/${c.id}/materials`), 'Classes'));
      here.filter((x) => v && m(x.name)).slice(0, 8).forEach((x) => add(x.ic, x.name, '', () => go(x.href), 'On this page'));
      pages.filter(([n]) => m(n)).forEach(([n, u, ic]) => add(ic, n, '', () => go(u), 'Go to'));
      if (v) add('search', `Search Schoology for “${q.value.trim()}”`, '', () => go(SEARCH(q.value.trim())), 'Search');
      pick(0);
    }
    q.oninput = draw;
    q.onkeydown = (e) => {
      if (e.key === 'ArrowDown') { e.preventDefault(); pick(sel + 1); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); pick(sel - 1); }
      else if (e.key === 'Enter') { e.preventDefault(); const it = items[sel]; if (it) { close(); it.fn(); } }
      else if (e.key === 'Escape') { e.preventDefault(); close(); }
    };
    draw();
    setTimeout(() => q.focus(), 20);
  }
  const SEARCH = (s) => `/search?page=0&s=${encodeURIComponent(s)}`;
  addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'k') { e.preventDefault(); e.stopPropagation(); palette(); }
  }, true);

  // ------------------------------------------------------------ a class
  // Its picture and the menu (materials, updates, grades, apps, info) folded into one
  // dropdown, so the materials get the room.
  function classPage() {
    const side = $('#sidebar-left');
    const top = $('#center-top');
    if (!side || !top || $('.sx-class-head')) return;
    H.classList.add('sx-folded');
    const head = h('div', 'sx-class-head');
    const pic = $('.profile-picture img', side);
    const pp = h('span', 'pic');
    if (pic && /^https:\/\//.test(pic.src)) { const im = h('img'); im.src = pic.src; im.alt = ''; pp.append(im); }
    const btn = h('button', 'sx-btn sx-class-menu'); btn.append(icon('menu'), h('span', '', 'Class menu'), icon('down'));
    const holder = h('div', 'sx-side-pop');
    btn.onclick = (e) => {
      e.stopPropagation();
      const open = !holder.classList.contains('on');
      holder.classList.toggle('on', open);
      btn.classList.toggle('open', open);
      if (open) { const r = btn.getBoundingClientRect(); holder.style.top = `${Math.round(r.bottom + 8)}px`; holder.style.left = `${Math.round(r.left)}px`; }
    };
    document.addEventListener('mousedown', (e) => { if (holder.classList.contains('on') && !holder.contains(e.target) && !btn.contains(e.target)) { holder.classList.remove('on'); btn.classList.remove('open'); } });
    holder.append(side);
    $('#body').append(holder);
    head.append(pp, btn);
    top.prepend(head);
  }
  // Right side of a class: how your latest work went. The overall grade stays off class
  // pages on purpose; it's on the Grades page.
  async function classSide() {
    const col = $('#right-column-inner') || $('#right-column');
    if (!col || !courseId || $('.sx-side-cards')) return;
    const wrap = h('div', 'sx-side-cards');
    col.prepend(wrap);
    let d;
    try { d = await classGrades(courseId); } catch { return; }
    const graded = d.items.filter((i) => i.grade != null && !i.excused).sort((a, b) => b.when - a.when);
    const missing = d.items.filter((i) => i.missing);
    if (missing.length) wrap.append(listCard(`Missing · ${missing.length}`, missing.slice(0, 5), 'r'));
    if (graded.length) wrap.append(listCard('Recently graded', graded.slice(0, 7)));
  }
  function listCard(name, items, cls) {
    const c = h('div', `sx-card sx-list${cls ? ` ${cls}` : ''}`);
    c.append(h('div', 'sx-card-h', name));
    for (const i of items) {
      const a = h('a', 'sx-li');
      const u = safeUrl(i.url); if (u) a.href = u;
      const p = i.max > 0 && i.grade != null ? (i.grade / i.max) * 100 : null;
      a.append(h('span', 't', i.title), h('span', `s ${i.missing ? 'r' : tone(p)}`, i.grade == null ? '–' : `${+i.grade.toFixed(2)}/${+i.max.toFixed(2)}`));
      c.append(a);
    }
    return c;
  }
  // The materials list: each row knows its kind, for its icon tile.
  function materials() {
    for (const tr of $$('#folder-contents-table tr:not([data-sx])')) {
      tr.dataset.sx = '1';
      const kind = tr.classList.contains('material-row-folder') ? 'folder' : (/type-(\w+)/.exec(tr.className) || [])[1] || 'item';
      tr.classList.add(`sx-k-${kind}`);
    }
  }
  // The grades page: a What if button by each class.
  async function gradesPage() {
    let list = [];
    try { list = await courses(); } catch { return; }
    for (const el of $$('.gradebook-course:not([data-sx])')) {
      el.dataset.sx = '1';
      const titleEl = $('.gradebook-course-title', el) || el;
      const a = $('a[href*="/course/"]', el);
      const id = (a && (/\/course\/(\d+)/.exec(a.getAttribute('href')) || [])[1]) || (/(\d{6,})/.exec(el.id || '') || [])[1];
      if (!id) continue;
      const c = list.find((x) => x.id === id);
      const b = h('button', 'sx-btn accent sm'); b.append(icon('spark'), h('span', '', 'What if'));
      b.onclick = (e) => { e.preventDefault(); e.stopPropagation(); whatIf(id, c ? c.title : ''); };
      titleEl.append(b);
    }
  }

  // ------------------------------------------------------------ white boxes, dark text
  const rgb = (s) => { const m = /rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/.exec(s || ''); return m ? { r: +m[1], g: +m[2], b: +m[3], a: m[4] == null ? 1 : +m[4] } : null; };
  const lum = (c) => (0.299 * c.r + 0.587 * c.g + 0.114 * c.b) / 255;
  function even(root) {
    for (const el of root.querySelectorAll('#body, #body *')) {
      if (el.closest('.sgy-card, .fc-event, svg, img, #stratos-sc-pill, .sx-pop, .sx-modal-back, .sx-side-cards') || el.dataset.sx) continue;
      const c = getComputedStyle(el);
      if (c.display === 'none') continue;
      const bg = rgb(c.backgroundColor);
      if (bg && bg.a > 0.5 && lum(bg) > 0.82) {
        const r = el.getBoundingClientRect();
        if (r.width >= 12 && r.height >= 10) { el.style.setProperty('background-color', r.width > 400 ? 'transparent' : 'rgba(255,255,255,.07)', 'important'); el.dataset.sx = '1'; }
      }
      const fg = rgb(c.color);
      if (fg && el.childNodes.length && [...el.childNodes].some((n) => n.nodeType === 3 && n.nodeValue.trim()) && lum(fg) < 0.35) {
        const own = rgb(getComputedStyle(el).backgroundColor);
        if (!own || own.a < 0.5 || lum(own) < 0.5) { el.style.setProperty('color', '#eeedf3', 'important'); el.dataset.sx = '1'; }
      }
    }
  }
  let evenT = 0;
  const evenSoon = () => { clearTimeout(evenT); evenT = setTimeout(() => even(document), 250); };

  // ------------------------------------------------------------ the home page's classes
  // Each card says which section it is (data-key ".$<id>"). Stratos keeps the list, so the
  // buddy and these cards can follow your schedule. Classes you hide go to a shelf below.
  let fed = '';
  async function classes() {
    const items = $$('.course-dashboard .sgy-grid-layout__item');
    if (!items.length) return;
    const list = items.map((li) => {
      const id = (/\$(\d+)/.exec(li.getAttribute('data-key') || '') || [])[1];
      const title = li.querySelector('.course-dashboard__card-context-title')?.textContent.trim() || '';
      const sub = li.querySelector('.sgy-card-subcontext')?.textContent.trim() || '';
      return { li, id, title, section: sub };
    }).filter((x) => x.id && x.title);
    const key = list.map((x) => x.id).join(',');
    let st;
    if (key !== fed) {
      fed = key;
      st = await bridge.feed({ sections: list.map((x) => ({ id: x.id, title: x.title, section: x.section, due: [] })) });
      stateP = Promise.resolve(st);
    } else st = await state(true);
    if (!st?.cards) return;
    const by = new Map(st.cards.map((c) => [c.id, c]));
    const ul = items[0].parentElement;
    const rank = (x) => { const c = by.get(x.id); return c?.hidden ? 9 : c?.now ? 0 : c?.next ? 1 : 2; };
    const sorted = [...list].sort((a, b) => rank(a) - rank(b));
    const hid = [];
    sorted.forEach((x, i) => {
      const c = by.get(x.id);
      const card = x.li.querySelector('.sgy-card');
      if (!card) return;
      if (c?.cls?.color) card.style.setProperty('--sx-c', c.cls.color);
      card.classList.toggle('sx-now', !!c?.now);
      x.li.classList.toggle('sx-hidden', !!c?.hidden);
      if (c?.hidden) hid.push(x);
      card.querySelector('.sx-chip')?.remove();
      if (c?.now || c?.next) card.append(h('span', `sx-chip${c.now ? '' : ' next'}`, c.now ? 'Now' : 'Up next'));
      if (!card.querySelector('.sx-hide')) {
        const b = h('button', 'sx-hide'); b.append(icon('eyeOff')); b.title = 'Hide this class';
        b.addEventListener('click', async (e) => { e.preventDefault(); e.stopPropagation(); await bridge.hide(x.id, true); classes().catch(() => {}); }, true);
        card.append(b);
      }
      if (ul.children[i] !== x.li) ul.insertBefore(x.li, ul.children[i] || null);
    });
    // the shelf of hidden classes
    let shelf = $('.sx-shelf');
    if (!hid.length) { shelf?.remove(); return; }
    if (!shelf) { shelf = h('div', 'sx-shelf'); ul.parentElement.after(shelf); }
    shelf.replaceChildren(h('span', 'lab', `Hidden · ${hid.length}`));
    for (const x of hid) {
      const b = h('button', 'sx-chipbtn'); b.append(icon('eye'), h('span', '', x.title));
      b.title = 'Show this class again';
      b.onclick = async () => { await bridge.hide(x.id, false); classes().catch(() => {}); };
      shelf.append(b);
    }
  }

  // ------------------------------------------------------------ start
  hideTopBar();
  buildNav();
  if (page === 'course') { classPage(); classSide().catch(() => {}); materials(); }
  if (page === 'grades') gradesPage().catch(() => {});
  // Schoology keeps drawing (React parts, "load more"): look again when it does.
  let busy = false;
  const mo = new MutationObserver(() => {
    evenSoon();
    clearTimeout(hideTopBar.t); hideTopBar.t = setTimeout(hideTopBar, 300);
    if (page === 'course') { materials(); if (!$('.sx-class-head')) classPage(); if (!$('.sx-side-cards')) classSide().catch(() => {}); }
    if (page === 'grades' && $('.gradebook-course:not([data-sx])')) gradesPage().catch(() => {});
    if (!busy && $('.course-dashboard .sgy-grid-layout__item:not([data-sx-seen])')) {
      busy = true;
      $$('.course-dashboard .sgy-grid-layout__item').forEach((li) => { li.dataset.sxSeen = '1'; });
      classes().catch(() => {}).finally(() => { busy = false; });
    }
  });
  mo.observe(document.body, { childList: true, subtree: true });
  bridge.onChange(() => classes().catch(() => {}));
  even(document);
  classes().catch(() => {});
  ready();
})();
