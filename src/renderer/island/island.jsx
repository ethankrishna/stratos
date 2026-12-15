// Stratos island: one black shape at the top center of the page that morphs between
//  - the buddy: a little ball with eyes that watches your cursor, and the time. Hover or
//    click it for the date, your next class, a focus timer and the screenshot button.
//  - a media pill while something plays (hover or click it for track info and controls)
//  - a class countdown during school
//  - toasts and "Copied" notes, which grow out of the pill and shrink back into it
//  - developer mode (Ctrl+D): the buddy holds the device / console / screenshot tools
// The buddy has moods: a happy hop when something good happens, a z late at night (its eyes stay the ones you picked).
// The view is resized to what is showing (island:size in main.js), so the rest of the
// page stays clickable.
import { createRoot } from 'react-dom/client';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { EyeTracker } from './EyeTracker';
import './island.css';

const api = window.islandApi;
// Room around the shape for its shadow. The small pills get less, because the view's
// transparent margin still catches clicks meant for the page underneath.
const PAD = { big: [48, 36], small: [40, 32] };
const BOX = { pill: [200, 36], open: [360, 140], school: [200, 36], buddy: [112, 36], talk: [250, 36], home: [340, 0], dev: [336, 40], find: [340, 40], task: [300, 40], zoom: [216, 40] };
const NOTE_W = 340;

const fmt = (s) => {
  if (!s || !isFinite(s)) return '0:00';
  s = Math.floor(s);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
};

const Icon = ({ d, fill }) => <svg viewBox="0 0 24 24" className={fill ? 'fill' : ''}><path d={d} /></svg>;
const I = {
  play: 'M8 5.5v13l10.5-6.5z',
  pause: 'M7 5h3.5v14H7zM13.5 5H17v14h-3.5z',
  prev: 'M6 5h2v14H6zM19 5v14l-9.5-7z',
  next: 'M16 5h2v14h-2zM5 5v14l9.5-7z',
  back: 'M12 5a7 7 0 1 1-6.6 4.7M5 4v5h5',
  fwd: 'M12 5a7 7 0 1 0 6.6 4.7M19 4v5h-5',
  classes: 'M2 9l10-5 10 5-10 5zM6 11v5c0 1.5 2.7 3 6 3s6-1.5 6-3v-5M22 9v6',
  shot: 'M4 8V5.5A1.5 1.5 0 0 1 5.5 4H8M16 4h2.5A1.5 1.5 0 0 1 20 5.5V8M20 16v2.5a1.5 1.5 0 0 1-1.5 1.5H16M8 20H5.5A1.5 1.5 0 0 1 4 18.5V16M9 12h6M12 9v6',
  note: 'M9 18V6l10-2v12M9 18a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0zM19 16a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0z',
  success: 'M5 12.5l4.5 4.5L19 7.5',
  error: 'M7 7l10 10M17 7L7 17',
  warning: 'M12 7v6M12 16.5v.5',
  info: 'M12 11v6M12 7.5v.5',
  timer: 'M12 8v5l3 2M9 2h6M12 21a8 8 0 1 0 0-16 8 8 0 0 0 0 16z',
  lock: 'M7 11V8a5 5 0 0 1 10 0v3M6 11h12a1 1 0 0 1 1 1v7a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1v-7a1 1 0 0 1 1-1zM12 15v2',
  clip: 'M9 4h6v3H9zM8 5.5H6.5A1.5 1.5 0 0 0 5 7v12.5A1.5 1.5 0 0 0 6.5 21h11a1.5 1.5 0 0 0 1.5-1.5V7a1.5 1.5 0 0 0-1.5-1.5H16M9 13l2 2 4-4',
  desktop: 'M5 4.5h14a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2zM8.5 20h7M12 16.5V20',
  tablet: 'M7.5 3h9A2.5 2.5 0 0 1 19 5.5v13a2.5 2.5 0 0 1-2.5 2.5h-9A2.5 2.5 0 0 1 5 18.5v-13A2.5 2.5 0 0 1 7.5 3zM11 18h2',
  phone: 'M10 3h4a2.5 2.5 0 0 1 2.5 2.5v13A2.5 2.5 0 0 1 14 21h-4a2.5 2.5 0 0 1-2.5-2.5v-13A2.5 2.5 0 0 1 10 3zM11 5.5h2',
  rotate: 'M9 4h6a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H9a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2zM3 9a9 9 0 0 1 4-5M21 15a9 9 0 0 1-4 5',
  console: 'M5.5 4h13A2.5 2.5 0 0 1 21 6.5v11a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 17.5v-11A2.5 2.5 0 0 1 5.5 4zM7.5 9.5l3 2.5-3 2.5M12.5 15h4',
  reload: 'M20 12a8 8 0 1 1-2.3-5.7M20 4v5h-5',
};

// Developer mode: the buddy, wearing an orange ring, holding the tools.
const DEVICES = ['desktop', 'tablet', 'phone'];
function Dev({ d, look, mood, width }) {
  const go = (a) => (e) => { e.stopPropagation(); api.dev(a); };
  const tb = (a, title, on, dis) => (
    <button key={a} className={`dbtn${on ? ' on' : ''}`} disabled={dis} title={title} onClick={go(a)}><Icon d={I[a]} /></button>
  );
  return (
    <div className="layer dev-l" style={{ width }}>
      <span className={`dface${mood === 'happy' ? ' hop' : ''}`} title="Developer mode (Ctrl+D)">
        <EyeTracker size={22} shape={look.shape} eyes={look.eyes} eyeScale={1.25} follow={70} bounce={30} external reach={320} />
      </span>
      <div className="dseg">
        <i className="dhl" style={{ transform: `translateX(${Math.max(0, DEVICES.indexOf(d.device)) * 30}px)` }} />
        {tb('desktop', 'Desktop', d.device === 'desktop')}
        {tb('tablet', 'Tablet · iPad Air', d.device === 'tablet')}
        {tb('phone', 'Phone · iPhone 15', d.device === 'phone')}
      </div>
      {tb('rotate', 'Rotate', d.rotated, d.device === 'desktop')}
      <span className={`dsize${d.size ? '' : ' empty'}`}>{d.size}</span>
      <i className="dsep" />
      {tb('console', 'Console (F12)', d.console)}
      {tb('shot', 'Copy a screenshot of an area', false)}
      {tb('reload', 'Hard reload (skip the cache)', false)}
      <button className="dbtn dclose" title="Leave developer mode (Ctrl+D)" onClick={go('close')}><Icon d={I.error} /></button>
    </div>
  );
}

// Find in page (Ctrl+F): the buddy holds a search box, the match count and next / previous.
function Find({ look, mood, found, openKey }) {
  const [q, setQ] = useState('');
  const box = useRef(null);
  useEffect(() => { box.current?.focus(); box.current?.select(); }, [openKey]);
  const step = (forward) => { if (q) api.find(q, { findNext: true, forward }); };
  return (
    <div className="layer find-l" onClick={(e) => e.stopPropagation()}>
      <span className={`fface${mood === 'happy' ? ' hop' : ''}`}>
        <EyeTracker size={22} shape={look.shape} eyes={look.eyes} eyeScale={1.25} follow={70} bounce={30} external reach={320} />
      </span>
      <svg className="fglass" viewBox="0 0 24 24"><circle cx="11" cy="11" r="7" /><path d="M20 20l-3.5-3.5" /></svg>
      <input
        ref={box} value={q} placeholder="Find in page" spellCheck={false}
        onChange={(e) => { setQ(e.target.value); api.find(e.target.value); }}
        onKeyDown={(e) => {
          if (e.key === 'Enter') { e.preventDefault(); step(!e.shiftKey); }
          else if (e.key === 'Escape') { e.preventDefault(); api.findClose(); }
          else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') { e.preventDefault(); e.target.select(); }
        }}
      />
      <span className={`fcount${q && found && !found.total ? ' none' : ''}`}>{q && found ? `${found.total ? found.active : 0}/${found.total}` : ''}</span>
      <button className="dbtn" title="Previous (Shift+Enter)" disabled={!found?.total} onClick={() => step(false)}><Icon d="M6 15l6-6 6 6" /></button>
      <button className="dbtn" title="Next (Enter)" disabled={!found?.total} onClick={() => step(true)}><Icon d="M6 9l6 6 6-6" /></button>
      <button className="dbtn dclose" title="Close (Esc)" onClick={() => api.findClose()}><Icon d={I.error} /></button>
    </div>
  );
}

// Ctrl + / Ctrl - : how big the page is now, with buttons to keep going or reset.
function Zoom({ pct, onUse }) {
  const b = (label, title, d) => <button className="dbtn" title={title} onClick={(e) => { e.stopPropagation(); onUse(); api.zoom(d); }}>{label}</button>;
  return (
    <div className="layer zoom-l" onClick={(e) => e.stopPropagation()}>
      <svg className="zglass" viewBox="0 0 24 24"><circle cx="11" cy="11" r="7" /><path d="M20 20l-3.5-3.5" /></svg>
      {b(<Icon d="M6 12h12" />, 'Smaller (Ctrl -)', -1)}
      <span className="zpct" key={pct}>{pct}%</span>
      {b(<Icon d="M12 6v12M6 12h12" />, 'Bigger (Ctrl +)', 1)}
      <button className={`zreset${pct === 100 ? ' off' : ''}`} title="Back to 100% (Ctrl 0)" onClick={(e) => { e.stopPropagation(); onUse(); api.zoom(0); }}>Reset</button>
    </div>
  );
}

// The buddy narrates a job the browser is doing (like getting your schedule from PowerSchool).
function Task({ t, look, mood }) {
  return (
    <div className="layer task-l">
      <span className={`fface${t.icon === 'scan' ? ' scan' : ''}${mood === 'happy' ? ' hop' : ''}`}>
        <EyeTracker size={22} shape={look.shape} eyes={look.eyes} eyeScale={1.25} follow={70} bounce={30} external reach={320} />
      </span>
      <span className="ttext" key={t.text}>{t.text}</span>
      {t.icon === 'key'
        ? <svg className="ticon" viewBox="0 0 24 24"><circle cx="8" cy="15" r="4" /><path d="M10.8 12.2L20 3M16 7l3 3M14 9l2 2" /></svg>
        : <span className={`tspin${t.icon === 'scan' ? ' scan' : ''}`} />}
      <button className="dbtn dclose" title="Stop" onClick={(e) => { e.stopPropagation(); api.taskStop?.(); }}><Icon d={I.error} /></button>
    </div>
  );
}

function Eq({ paused }) {
  return <span className={`eq${paused ? ' paused' : ''}`}><i /><i /><i /><i /></span>;
}

function Art({ m, big }) {
  const [broken, setBroken] = useState(false);
  useEffect(() => setBroken(false), [m.art, m.favicon]);
  const src = !broken && (m.art || m.favicon);
  return (
    <span className={`art${big ? ' big' : ''}${m.art && !broken ? '' : ' fav'}`}>
      {src ? <img src={src} alt="" onError={() => setBroken(true)} /> : <Icon d={I.note} />}
    </span>
  );
}

function Media({ m }) {
  const act = (a) => (e) => { e.stopPropagation(); api.media(m.id, a); };
  const pct = m.duration ? Math.min(100, (m.time / m.duration) * 100) : 0;
  return (
    <>
      <div className="layer mini">
        <Art m={m} />
        <span className="mt">{m.title}</span>
        <Eq paused={m.paused} />
      </div>
      <div className="layer full">
        <div className="row">
          <button className="go" onClick={act('open')} title="Go to tab">
            <Art m={m} big />
            <span className="meta"><b>{m.title}</b><span>{m.artist}</span></span>
          </button>
          <button className="snap" onClick={(e) => { e.stopPropagation(); api.screenshot(); }} title="Screenshot an area">
            <Icon d={I.shot} />
          </button>
        </div>
        {m.duration > 0 && (
          <div className="bar">
            <span>{fmt(m.time)}</span>
            <div className="track"><i style={{ width: `${pct}%` }} /></div>
            <span>{fmt(m.duration)}</span>
          </div>
        )}
        <div className="ctl">
          <button onClick={act('prev')} title="Previous"><Icon d={I.prev} fill /></button>
          <button onClick={act('back')} title="Back 10s"><Icon d={I.back} /></button>
          <button className="pp" onClick={act('toggle')} title={m.paused ? 'Play' : 'Pause'}>
            <Icon d={m.paused ? I.play : I.pause} fill />
          </button>
          <button onClick={act('forward')} title="Forward 10s"><Icon d={I.fwd} /></button>
          <button onClick={act('next')} title="Next"><Icon d={I.next} fill /></button>
        </div>
      </div>
    </>
  );
}

function Note({ t, innerRef, onButton }) {
  const kind = t.lock ? 'lock' : t.clip ? 'clip' : I[t.type] ? t.type : 'info';
  return (
    <div className="layer note">
      <div ref={innerRef} className="note-in" key={t.key}>
        <div className="nhead">
          <span className={`badge ${kind}`}><Icon d={I[kind]} /></span>
          <span className="ntext">
            <b>{t.title}</b>
            {t.description && !t.clip?.img && <span>{t.description}</span>}
          </span>
          {t.button && <button className="nbtn" onClick={onButton}>{t.button.title}</button>}
        </div>
        {t.clip?.text && <div className="clip-text">{t.clip.text}</div>}
        {t.clip?.img && (
          <div className="clip-shot">
            <img src={t.clip.img} alt="" />
            {t.description && <span>{t.description}</span>}
          </div>
        )}
      </div>
    </div>
  );
}

// How far along a class is: minutes left, and 0-100 through it (0 before it starts).
function classTime(s, now) {
  const left = Math.max(0, s.seconds - (now - s.at) / 1000);
  const span = s.state === 'in' && s.progress < 1 ? (s.seconds / (1 - s.progress)) : 0;
  return { mins: Math.ceil(left / 60), pct: span ? Math.min(100, (1 - left / span) * 100) : 0 };
}
const minsText = (m) => (m >= 60 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${m}m`);

// Class countdown with the buddy turned off: only when nothing plays.
function School({ s, now }) {
  const { mins, pct } = classTime(s, now);
  return (
    <div className="layer school-l">
      <span className="sdot" style={{ background: s.color || '#a78bfa' }}>{s.dayLabel}</span>
      <span className="mt">{s.state === 'in' ? s.name : `${s.name} next`}</span>
      <span className="sleft">{minsText(mins)}</span>
      {s.state === 'in' && <i className="sbar" style={{ width: `${pct}%` }} />}
    </div>
  );
}

const clock = (d) => d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }).replace(/\s?[AP]M$/i, '');
const mmss = (ms) => { const t = Math.max(0, Math.ceil(ms / 1000)); return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, '0')}`; };
const greeting = (d) => { const h = d.getHours(); return h < 5 ? 'Up late?' : h < 12 ? 'Good morning!' : h < 17 ? 'Good afternoon!' : h < 21 ? 'Good evening!' : 'Almost bedtime!'; };

// A soft two-note chime for the end of a focus timer (made here, no sound files).
function chime() {
  try {
    const ac = new AudioContext();
    [[660, 0], [880, 0.18]].forEach(([f, at]) => {
      const o = ac.createOscillator();
      const g = ac.createGain();
      o.type = 'sine'; o.frequency.value = f;
      g.gain.setValueAtTime(0, ac.currentTime + at);
      g.gain.linearRampToValueAtTime(0.12, ac.currentTime + at + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, ac.currentTime + at + 0.6);
      o.connect(g).connect(ac.destination);
      o.start(ac.currentTime + at); o.stop(ac.currentTime + at + 0.65);
    });
    setTimeout(() => ac.close(), 1200);
  } catch { /* no audio */ }
}

// The buddy: always there when nothing else is. During school a ring in the class's color
// fills around it as the class goes on, and the class and time left stand in for the clock.
function Buddy({ now, timerEnd, talking, onTalk, look, mood, cls, width }) {
  const left = timerEnd ? timerEnd - now : 0;
  const face = <EyeTracker size={cls ? 20 : 24} shape={look.shape} eyes={look.eyes} eyeScale={1.25} follow={70} bounce={30} external reach={320} onTalk={onTalk} />;
  if (cls) {
    const { mins, pct } = classTime(cls, now);
    return (
      <div className={`layer buddy-l cls${mood === 'happy' ? ' hop' : ''}`} style={{ width }}>
        <span className="sring" style={{ '--c': cls.color || '#a78bfa', '--cp': pct / 100 }}><i />{face}</span>
        {!talking && <>
          <span className="mt">{cls.state === 'in' ? cls.name : `${cls.name} next`}</span>
          <span className="sleft">{minsText(mins)}</span>
        </>}
      </div>
    );
  }
  return (
    <div className={`layer buddy-l${mood === 'happy' ? ' hop' : ''}`}>
      {face}
      {!talking && (timerEnd
        ? <span className="bt timer"><Icon d={I.timer} />{mmss(left)}</span>
        : <span className="bt">{clock(new Date(now))}{mood === 'sleepy' && <i className="zz">z</i>}</span>)}
    </div>
  );
}

// "Custom": becomes a small minutes box; Enter starts the timer.
function CustomChip({ startTimer }) {
  const [edit, setEdit] = useState(false);
  const [v, setV] = useState('45');
  const box = useRef(null);
  useEffect(() => { if (edit) { box.current?.focus(); box.current?.select(); } }, [edit]);
  const go = () => { const m = Math.round(Number(v)); if (m >= 1 && m <= 180) startTimer(m); setEdit(false); };
  if (!edit) return <button className="chip" title="Pick your own length" onClick={(e) => { e.stopPropagation(); setEdit(true); }}>Custom</button>;
  return (
    <span className="chip cmin" onClick={(e) => e.stopPropagation()}>
      <input
        ref={box} type="number" min="1" max="180" value={v} onChange={(e) => setV(e.target.value)}
        onKeyDown={(e) => { if (e.key === 'Enter') go(); else if (e.key === 'Escape') setEdit(false); }}
        onBlur={() => setEdit(false)}
      />min
    </span>
  );
}

// Hovered or clicked: the buddy's home card.
// What's next today, from your calendars and classes. Click for the whole week.
function Agenda({ cal, now }) {
  const time = (ms) => new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }).replace(/\s?(AM|PM)$/i, (m) => m.trim().toLowerCase());
  return (
    <button className="hcal" onClick={(e) => { e.stopPropagation(); api.openCalendar?.(); }} title="Open your calendar">
      <span className="hcal-h"><Icon d="M7 3v3M17 3v3M4 8h16M5 5h14a1 1 0 0 1 1 1v13a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1z" />{cal.when}<i>Calendar ›</i></span>
      {cal.items.map((e, i) => (
        <span key={i} className={`hev${e.start <= now && now < e.end ? ' now' : ''}`}>
          <span className="hdot" style={{ background: e.color || '#85B7EB' }} />
          <span className="hev-t">{e.allDay ? 'All day' : e.start <= now && now < e.end ? 'Now' : time(e.start)}</span>
          <span className="hev-n">{e.title}</span>
        </span>
      ))}
    </button>
  );
}

// Your tasks: what's due soon, check them off, or add one.
function TaskMini({ tasks, now }) {
  const [q, setQ] = useState('');
  const [gone, setGone] = useState({});  // checked a moment ago: fade out
  const label = (t) => {
    if (!t.due) return '';
    const end = t.allDay ? t.due + 86400000 : t.due;
    if (end < now) return 'Late';
    const d = new Date(t.due);
    const today = new Date(now);
    const sameDay = d.toDateString() === today.toDateString();
    const tmr = new Date(today.getFullYear(), today.getMonth(), today.getDate() + 1).toDateString() === d.toDateString();
    const time = t.allDay ? '' : ` ${d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }).replace(/\s?(AM|PM)$/i, (m) => m.trim().toLowerCase())}`;
    return `${sameDay ? 'Today' : tmr ? 'Tmrw' : d.toLocaleDateString([], { weekday: 'short' })}${time}`;
  };
  return (
    <div className="htasks" onClick={(e) => e.stopPropagation()}>
      <button className="hcal-h" onClick={() => api.openCalendar?.()} title="All your tasks">
        <Icon d="M9 11l3 3 8-8M20 12v7a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1h11" />Tasks
        {tasks.open > 0 && <b className={tasks.overdue ? 'late' : ''}>{tasks.overdue ? `${tasks.overdue} late` : `${tasks.open} to do`}</b>}
        <i>All ›</i>
      </button>
      {tasks.items.map((t) => (
        <span key={t.id} className={`htask${gone[t.id] ? ' gone' : ''}`}>
          <button className="tick" style={{ '--c': t.color }} title="Done" onClick={() => { setGone((g) => ({ ...g, [t.id]: 1 })); setTimeout(() => api.taskToggle?.(t.id), 380); }} />
          <span className="hev-n">{t.title}</span>
          <span className={`tdue${label(t) === 'Late' ? ' late' : ''}`}>{label(t)}</span>
        </span>
      ))}
      <input
        className="tadd" value={q} placeholder="Add a task…" maxLength={200} spellCheck={false}
        onChange={(e) => setQ(e.target.value)}
        onKeyDown={(e) => { if (e.key === 'Enter' && q.trim()) { api.taskAdd?.(q); setQ(''); } else if (e.key === 'Escape') setQ(''); }}
      />
    </div>
  );
}

function Home({ now, school, cal, timerEnd, startTimer, stopTimer, breakIn, innerRef, look }) {
  const d = new Date(now);
  return (
    <div className="layer home-l">
      <div ref={innerRef} className="home-in">
        <div className="hrow">
          <EyeTracker size={40} shape={look.shape} eyes={look.eyes} eyeScale={1.2} follow={70} bounce={30} external reach={320} />
          <div className="hhead">
            <b>{greeting(d)}</b>
            <span>{d.toLocaleDateString([], { weekday: 'long', month: 'long', day: 'numeric' })}</span>
          </div>
          <button className="snap" onClick={(e) => { e.stopPropagation(); api.openClasses(); }} title="Your classes"><Icon d={I.classes} /></button>
          <button className="snap" onClick={(e) => { e.stopPropagation(); api.screenshot(); }} title="Screenshot an area (Ctrl+Shift+X)"><Icon d={I.shot} /></button>
        </div>
        {cal?.items?.length > 0 && <Agenda cal={cal} now={now} />}
        {cal?.tasks && <TaskMini tasks={cal.tasks} now={now} />}
        {school?.summary && !cal?.items?.length && <div className="hline"><span className="hdot" style={{ background: school.color || '#a78bfa' }} />{school.summary}</div>}
        <div className="hfocus">
          <span className="hlabel"><Icon d={I.timer} />Focus</span>
          {timerEnd ? (
            <>
              <span className="hcount">{mmss(timerEnd - now)}</span>
              <button className="chip on" onClick={(e) => { e.stopPropagation(); stopTimer(); }}>Stop</button>
            </>
          ) : (
            <>
              {[5, 15, 25].map((m) => (
                <button key={m} className="chip" onClick={(e) => { e.stopPropagation(); startTimer(m); }}>{m} min</button>
              ))}
              <CustomChip startTimer={startTimer} />
            </>
          )}
        </div>
        {breakIn != null && <div className="hfoot">Next stretch break in {breakIn} min</div>}
      </div>
    </div>
  );
}

function App() {
  const [media, setMedia] = useState(null);
  const [open, setOpen] = useState(false);
  const [note, setNote] = useState(null);
  const [noteH, setNoteH] = useState(48);
  const [homeH, setHomeH] = useState(150);
  const [sch, setSch] = useState(null);
  const [cfg, setCfg] = useState({ buddy: true });
  const [now, setNow] = useState(Date.now());
  const [timerEnd, setTimerEnd] = useState(0);
  const [timerLen, setTimerLen] = useState(0);
  const [dev, setDev] = useState(null);
  const [find, setFind] = useState(0);   // > 0 while the find box is open (bumps to refocus)
  const [found, setFound] = useState(null);
  const [task, setTask] = useState(null);
  const [cal, setCal] = useState(null);
  const [zoomPct, setZoomPct] = useState(0);
  const zoomT = useRef(0);
  const keepZoom = (pct) => { if (pct) setZoomPct(pct); clearTimeout(zoomT.current); zoomT.current = setTimeout(() => setZoomPct(0), 1800); };
  const [happy, setHappy] = useState(false);
  const happyT = useRef(0);
  // happy for a little while; after a message, it lasts past it so the hop is seen
  const cheer = (after = 0) => { clearTimeout(happyT.current); setHappy(true); happyT.current = setTimeout(() => setHappy(false), after + 2600); };
  const [talking, setTalking] = useState(false);
  const noteRef = useRef(null);
  const homeRef = useRef(null);
  const timer = useRef(0);
  const leave = useRef(0);
  const sent = useRef('0x0');
  const shrink = useRef(0);
  const lastNote = useRef(null); // kept on screen while the shape shrinks back

  const startNoteTimer = (ms) => { clearTimeout(timer.current); timer.current = setTimeout(() => setNote(null), ms); };
  const showNote = (t) => {
    const duration = t.duration ?? (t.button ? 6000 : 3500);
    setNote({ ...t, key: Math.random(), duration });
    startNoteTimer(duration);
  };

  useEffect(() => {
    api.onMedia((m) => { setMedia(m); if (!m) setOpen(false); });
    api.onSchool((v) => setSch(v));
    api.onConfig((c) => setCfg(c));
    api.onToast((t) => { showNote(t); if (t.type === 'success') cheer(t.duration ?? (t.button ? 6000 : 3500)); });
    api.onDev(setDev);
    api.onFind?.((open) => { setFind((n) => (open ? n + 1 : 0)); if (!open) setFound(null); });
    api.onFound?.(setFound);
    api.onTask?.(setTask);
    api.onCalendar?.(setCal);
    api.onCheer?.(() => cheer());
    api.onZoom?.((pct) => keepZoom(pct));
    // a focus session started from Settings or the new tab page runs the same timer
    api.onFocus?.((end, len) => { setTimerLen(len); setTimerEnd(end); setNow(Date.now()); });
    // the pointer over the page, relayed by the browser, for the buddy's eyes
    api.onPointer((x, y) => window.dispatchEvent(new CustomEvent('drift-pointer', { detail: x == null ? null : { x, y } })));
  }, []);

  // The browser pauses distracting sites while the focus timer runs.
  useEffect(() => { api.focus?.(timerEnd); }, [timerEnd]);

  // one clock for the time, the countdowns and the focus timer
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), timerEnd ? 1000 : 5000);
    return () => clearInterval(id);
  }, [timerEnd]);
  useEffect(() => {
    if (!timerEnd || now < timerEnd) return;
    setTimerEnd(0);
    chime();
    cheer(9000);
    showNote({ type: 'success', title: 'Time\'s up! Great focus 🎉', description: 'Take a little break: stretch, get some water, look out the window.', duration: 9000 });
  }, [now, timerEnd]);

  // Fit the shape to the note's and the home card's content (late images included).
  const fitTo = (ref, set, on) => () => {
    const el = ref.current;
    if (!on || !el) return undefined;
    const fit = () => set(Math.ceil(el.getBoundingClientRect().height));
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(el);
    return () => ro.disconnect();
  };
  useLayoutEffect(fitTo(noteRef, setNoteH, note), [note]);

  const pill = sch?.pill;
  const schoolOn = pill && pill.seconds - (now - pill.at) / 1000 > 0;
  if (note) lastNote.current = note;
  const state = note ? 'note'
    : zoomPct ? 'zoom'
    : find ? 'find'
    : task ? 'task'
    : dev ? 'dev'
      : media ? (open ? 'open' : 'pill')
      : schoolOn && !cfg.buddy ? 'school'
        : cfg.buddy ? (open ? 'home' : talking ? 'talk' : 'buddy')
          : 'none';
  useLayoutEffect(fitTo(homeRef, setHomeH, state === 'home'), [state]);
  const [bw, bh] = state === 'note' ? [NOTE_W, noteH] : state === 'home' ? [BOX.home[0], homeH]
    : state === 'dev' ? [dev.size ? 400 : 336, 40] : state === 'buddy' && schoolOn ? BOX.school : BOX[state] || [120, 36];
  const [padX, padY] = ['note', 'open', 'home'].includes(state) ? PAD.big : PAD.small;

  // Size the view: grow at once, shrink once the morph has finished.
  useEffect(() => {
    const w = state === 'none' ? 0 : bw + padX;
    const h = state === 'none' ? 0 : bh + padY;
    const key = `${w}x${h}`;
    clearTimeout(shrink.current);
    if (key === sent.current) return;
    const [pw, ph] = sent.current.split('x').map(Number);
    const send = () => { sent.current = key; api.size(w, h); };
    if (w >= pw && h >= ph) send();
    else shrink.current = setTimeout(send, state === 'none' ? 420 : 560);
  }, [state, bw, bh, padX, padY]);

  // Hovering opens the card after a short pause, so moving the cursor across the top of
  // the page doesn't pop it open over what you were about to click.
  const hover = useRef(0);
  const enter = () => {
    clearTimeout(leave.current);
    clearTimeout(hover.current);
    if (note) clearTimeout(timer.current); // reading it: keep it up
    else if (!dev && (media || cfg.buddy)) hover.current = setTimeout(() => setOpen(true), open ? 0 : 350);
  };
  const exit = () => {
    clearTimeout(hover.current);
    leave.current = setTimeout(() => setOpen(false), 260);
    if (note) startNoteTimer(1600);
  };
  const radius = state === 'open' || state === 'home' ? 26 : state === 'note' ? 22 : 18;
  // The buddy's look from Settings; the eyes are dark on a light body and light on a dark one.
  const body = /^#[0-9a-f]{6}$/i.test(cfg.color || '') ? cfg.color : '#f3f2f8';
  const lum = (() => { const n = parseInt(body.slice(1), 16); return (0.299 * (n >> 16) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255)) / 255; })();
  // late at night (and not doing anything) the buddy gets sleepy; good news makes it happy
  const hour = new Date(now).getHours();
  const mood = happy ? 'happy' : (hour >= 22 || hour < 6) && !timerEnd ? 'sleepy' : '';
  const look = { shape: cfg.shape || 'Ball', eyes: mood === 'happy' ? 'Happy' : (cfg.eyes || 'Slant') };
  const tone = { '--buddy-body': body, '--buddy-eye': lum > 0.55 ? '#0b0a0f' : '#ffffff' };
  const breakIn = cfg.breakAt ? Math.max(1, Math.round((cfg.breakAt - now) / 60000)) : null;

  return (
    <>
    {/* a soft colored glow under the shape, fully faded out inside the view's margin */}
    <div className={`glow ${state}${cfg.glow === false ? ' off' : ''}`} style={{ width: Math.max(0, bw - 8), height: Math.max(0, bh - 8), borderRadius: radius }} />
    <div
      className={`island ${state}`}
      style={{ width: bw, height: bh, borderRadius: radius, ...tone }}
      onMouseEnter={enter}
      onMouseLeave={exit}
      onClick={() => { if (state === 'pill' || state === 'buddy') setOpen(true); }}
      onContextMenu={(e) => {
        e.preventDefault();
        if (state === 'pill' || state === 'open') api.hideMedia();
        else if (state === 'buddy' || state === 'home') api.hideBuddy();
        else if (state === 'dev') api.dev('close');
        else if (state === 'find') api.findClose();
      }}
    >
      {/* a running focus timer drains a yellow ring around the shape, clockwise from the top */}
      {timerEnd > 0 && state !== 'none' && (
        <div className="tring" style={{ '--p': Math.max(0, Math.min(1, (timerEnd - now) / (timerLen || 1))) }} />
      )}
      {dev && <Dev d={dev} look={look} mood={mood} width={state === 'dev' ? bw : 336} />}
      {find > 0 && <Find look={look} mood={mood} found={found} openKey={find} />}
      {task && <Task t={task} look={look} mood={mood} />}
      {zoomPct > 0 && <Zoom pct={zoomPct} onUse={() => keepZoom(0)} />}
      {media && <Media m={media} />}
      {schoolOn && !media && !cfg.buddy && <School s={pill} now={now} />}
      {cfg.buddy && !media && (
        <>
          <Buddy look={look} mood={mood} now={now} timerEnd={timerEnd} talking={talking} cls={schoolOn ? pill : null} width={BOX.school[0]} onTalk={(v) => { if (v) clearTimeout(hover.current); setTalking(v); }} />
          {state === 'home' && (
            <Home
              look={look} now={now} school={sch} cal={cal} timerEnd={timerEnd} breakIn={breakIn} innerRef={homeRef}
              startTimer={(m) => { setTimerLen(m * 60000); setTimerEnd(Date.now() + m * 60000); setNow(Date.now()); }}
              stopTimer={() => setTimerEnd(0)}
            />
          )}
        </>
      )}
      {(note || lastNote.current) && (
        <Note
          t={note || lastNote.current}
          innerRef={noteRef}
          onButton={(e) => { e.stopPropagation(); if (note?.button) api.action(note.button.id); setNote(null); }}
        />
      )}
    </div>
    </>
  );
}

createRoot(document.getElementById('root')).render(<App />);
