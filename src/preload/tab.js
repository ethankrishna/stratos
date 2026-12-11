'use strict';
// Runs in every web page and iframe before page scripts: applies cosmetic ad filters.
const { ipcRenderer, webFrame, contextBridge } = require('electron');

try {
  if (/^https?:/.test(location.href)) {
    const r = ipcRenderer.sendSync('drift:cosmetics', location.href);
    if (r) {
      if (r.styles) webFrame.insertCSS(r.styles, { cssOrigin: 'user' });
      // Each scriptlet in its own block: several declare the same helpers (class JSONPath…),
      // which would clash at the top level and take the whole scriptlet down with them.
      for (const s of r.scripts || []) webFrame.executeJavaScript(`{\n${s}\n}`).catch(() => {});
    }
  }
} catch { /* never break the page */ }

// The camera and microphone you picked in Stratos' permission popup: when a site asks for
// "a microphone" without naming one, it gets the one you picked. Device names are matched
// in the page (ids differ per site). Updates arrive with a private event name only this
// preload and the page's wrapper know.
if (/^https?:/.test(location.href)) {
  let pref = {};
  try { pref = ipcRenderer.sendSync('perm:devices') || {}; } catch { /* none */ }
  const ev = `sx-media-${Math.random().toString(36).slice(2)}`;
  webFrame.executeJavaScript(`(() => {
    const md = navigator.mediaDevices;
    if (!md || !md.getUserMedia) return;
    let pref = ${JSON.stringify({ audio: typeof pref.audio === 'string' ? pref.audio : '', video: typeof pref.video === 'string' ? pref.video : '' })};
    document.addEventListener(${JSON.stringify(ev)}, (e) => { try { pref = JSON.parse(e.detail); } catch {} });
    const orig = md.getUserMedia.bind(md);
    const named = (c) => c && typeof c === 'object' && 'deviceId' in c;
    const kindOf = { audio: 'audioinput', video: 'videoinput' };
    async function pick(c) {
      if (!c || typeof c !== 'object') return null;
      const want = ['audio', 'video'].filter((k) => c[k] && pref[k] && !named(c[k]));
      if (!want.length) return null;
      const list = await md.enumerateDevices();
      let out = null;
      for (const k of want) {
        const d = list.find((x) => x.kind === kindOf[k] && x.label === pref[k]);
        if (d && d.deviceId) { out = out || { ...c }; out[k] = { ...(typeof c[k] === 'object' ? c[k] : {}), deviceId: { exact: d.deviceId } }; }
      }
      return out;
    }
    const wrapped = async function getUserMedia(c) {
      let better = null;
      try { better = await pick(c); } catch {}
      if (better) { try { return await orig(better); } catch {} }
      const s = await orig(c);
      // The first time, device names only become readable once you've allowed it: switch to
      // the one you picked now, if this isn't it.
      try {
        const again = await pick(c);
        const wrong = again && ['audio', 'video'].some((k) => again[k] && named(again[k]) && s.getTracks().some((t) => t.kind === k && t.label !== pref[k]));
        if (wrong) { const s2 = await orig(again); s.getTracks().forEach((t) => t.stop()); return s2; }
      } catch {}
      return s;
    };
    Object.defineProperty(wrapped, 'name', { value: 'getUserMedia' });
    wrapped.toString = () => 'function getUserMedia() { [native code] }';
    md.getUserMedia = wrapped;
  })()`).catch(() => {});
  ipcRenderer.on('media-devices', (_e, d) => {
    document.dispatchEvent(new CustomEvent(ev, { detail: JSON.stringify({ audio: d?.audio || '', video: d?.video || '' }) }));
  });
}

// Google sign-in: hide the Chrome-only properties so the page matches the Firefox user
// agent Stratos sends there (see main.js). Runs before Google's own scripts.
// The page's navigator is set here too, so it matches even when the user agent couldn't be
// switched in time (a redirect into Google from another site).
if (location.hostname === 'accounts.google.com') {
  const os = process.platform === 'win32' ? ['Windows NT 10.0; Win64; x64', 'Win32', 'Windows NT 10.0; Win64; x64']
    : process.platform === 'darwin' ? ['Macintosh; Intel Mac OS X 10.15', 'MacIntel', 'Intel Mac OS X 10.15']
      : ['X11; Linux x86_64', 'Linux x86_64', 'Linux x86_64'];
  const ua = `Mozilla/5.0 (${os[0]}; rv:146.0) Gecko/20100101 Firefox/146.0`;
  webFrame.executeJavaScript(`(() => {
    const def = (k, v) => { try { Object.defineProperty(Navigator.prototype, k, { get: () => v, configurable: true }); } catch {} };
    try { delete Navigator.prototype.userAgentData; } catch {}
    def('userAgent', ${JSON.stringify(ua)});
    def('appVersion', '5.0 (${process.platform === 'win32' ? 'Windows' : process.platform === 'darwin' ? 'Macintosh' : 'X11'})');
    def('platform', ${JSON.stringify(os[1])});
    def('oscpu', ${JSON.stringify(os[2])});
    def('vendor', '');
    def('productSub', '20100101');
    def('buildID', '20181001000000');
    try { delete window.chrome; } catch {}
  })()`).catch(() => {});
}

// First-run setup (stratos://welcome): the few settings it touches, import, and done.
if (location.href.startsWith('stratos://welcome')) {
  contextBridge.exposeInMainWorld('stratosWelcome', {
    get: () => ipcRenderer.invoke('settings:get'),
    set: (k, v) => ipcRenderer.invoke('settings:set', k, v),
    ws: (action) => ipcRenderer.invoke('settings:ws', action),
    browsers: () => ipcRenderer.invoke('settings:browsers'),
    appIcon: () => ipcRenderer.invoke('settings:appIcon'),
    importFrom: (id, what) => ipcRenderer.invoke('settings:import', id, what),
    welcome: () => ipcRenderer.send('settings:welcome'),
    done: () => ipcRenderer.send('settings:welcomeDone'),
    school: () => ipcRenderer.invoke('settings:school'),
    schoolImport: (host) => ipcRenderer.invoke('settings:schoolImport', String(host || '')),
    schoolGuess: () => ipcRenderer.invoke('settings:schoolGuess'),
    onSchoolImported: (fn) => ipcRenderer.on('school-imported', (_e, d) => fn(d)),
    schoologyImport: (host) => ipcRenderer.invoke('settings:schoologyImport', String(host || '')),
    onSchoologyImported: (fn) => ipcRenderer.on('schoology-imported', (_e, d) => fn(d)),
  });
}

// The "focus time" page shown instead of a paused site.
if (location.href.startsWith('stratos://focus')) {
  contextBridge.exposeInMainWorld('stratosFocus', {
    info: () => ipcRenderer.invoke('focus:info'),
    takeBreak: (url) => ipcRenderer.send('focus:break', String(url || '')),
    leave: () => ipcRenderer.send('focus:leave'),
  });
}

// Settings page API (only on stratos://settings).
if (location.href.startsWith('stratos://settings')) {
  contextBridge.exposeInMainWorld('driftSettings', {
    get: () => ipcRenderer.invoke('settings:get'),
    set: (k, v) => ipcRenderer.invoke('settings:set', k, v),
    ws: (action) => ipcRenderer.invoke('settings:ws', action),
    unshield: (host) => ipcRenderer.invoke('settings:unshield', host),
    clearData: () => ipcRenderer.invoke('settings:clearData'),
    updateLists: () => ipcRenderer.invoke('settings:updateLists'),
    restart: () => ipcRenderer.send('settings:restart'),
    extensions: () => ipcRenderer.invoke('settings:extensions'),
    removeExtension: (id) => ipcRenderer.invoke('settings:removeExtension', id),
    openWebStore: () => ipcRenderer.send('settings:openWebStore'),
    openClaude: () => ipcRenderer.send('settings:openClaude'),
    clearHistory: () => ipcRenderer.invoke('settings:clearHistory'),
    toast: (t) => ipcRenderer.send('settings:toast', t),
    school: () => ipcRenderer.invoke('settings:school'),
    schoolEdit: (a) => ipcRenderer.invoke('settings:schoolEdit', a),
    schoolResync: () => ipcRenderer.invoke('settings:schoolResync'),
    browsers: () => ipcRenderer.invoke('settings:browsers'),
    appIcon: () => ipcRenderer.invoke('settings:appIcon'),
    importFrom: (id, what) => ipcRenderer.invoke('settings:import', id, what),
    update: () => ipcRenderer.invoke('settings:update'),
    updateCheck: () => ipcRenderer.invoke('settings:updateCheck'),
    updateInstall: () => ipcRenderer.invoke('settings:updateInstall'),
    passwords: () => ipcRenderer.invoke('settings:passwords'),
    passwordReveal: (id) => ipcRenderer.invoke('settings:passwordReveal', id),
    passwordCopy: (id) => ipcRenderer.invoke('settings:passwordCopy', id),
    passwordDelete: (id) => ipcRenderer.invoke('settings:passwordDelete', id),
    passwordsImport: () => ipcRenderer.invoke('settings:passwordsImport'),
    passwordsExport: () => ipcRenderer.invoke('settings:passwordsExport'),
    focus: (minutes) => ipcRenderer.send('settings:focus', Number(minutes) || 0),
    focusState: () => ipcRenderer.invoke('settings:focusState'),
    schoolImport: (host) => ipcRenderer.invoke('settings:schoolImport', String(host || '')),
    schoolGuess: () => ipcRenderer.invoke('settings:schoolGuess'),
    onSchoolImported: (fn) => ipcRenderer.on('school-imported', (_e, d) => fn(d)),
    pickNewtabBg: () => ipcRenderer.invoke('settings:pickNewtabBg'),
    clearNewtabBg: () => ipcRenderer.invoke('settings:clearNewtabBg'),
    isDefault: () => ipcRenderer.invoke('settings:isDefault'),
    makeDefault: () => ipcRenderer.invoke('settings:makeDefault'),
    schoologyImport: (host) => ipcRenderer.invoke('settings:schoologyImport', String(host || '')),
    onSchoologyImported: (fn) => ipcRenderer.on('schoology-imported', (_e, d) => fn(d)),
    calendars: () => ipcRenderer.invoke('settings:calendars'),
    calAdd: (url, name, kind) => ipcRenderer.invoke('settings:calAdd', String(url || ''), String(name || ''), String(kind || 'auto')),
    calEdit: (id, a) => ipcRenderer.invoke('settings:calEdit', String(id), a),
    calRefresh: () => ipcRenderer.invoke('settings:calRefresh'),
    openCalendar: () => ipcRenderer.send('settings:openCalendar'),
    openClasses: () => ipcRenderer.send('settings:openClasses'),
    addonState: (name) => ipcRenderer.invoke('addons:state', String(name)),
    addonInstall: (name) => ipcRenderer.invoke('addons:install', String(name)),
    addonRemove: (name) => ipcRenderer.invoke('addons:remove', String(name)),
  });
}

// The calendar page (stratos://calendar).
if (location.href.startsWith('stratos://calendar')) {
  contextBridge.exposeInMainWorld('stratosCalendar', {
    range: (from, to) => ipcRenderer.invoke('cal:range', Number(from), Number(to)),
    settings: () => ipcRenderer.send('cal:settings'),
    tasks: () => ipcRenderer.invoke('tasks:list'),
    addTask: (title, due, allDay) => ipcRenderer.invoke('tasks:add', String(title || ''), due == null ? null : Number(due), !!allDay),
    toggleTask: (id) => ipcRenderer.invoke('tasks:toggle', String(id)),
    removeTask: (id) => ipcRenderer.invoke('tasks:remove', String(id)),
    openTask: (url) => ipcRenderer.send('tasks:open', String(url || '')),
    onTasksChanged: (fn) => ipcRenderer.on('tasks-changed', () => fn()),
  });
}

// The page that offers Stratos' look for Schoology (stratos://schoology).
if (/^stratos:\/\/(schoology|classes)(\/|$)/.test(location.href)) {
  contextBridge.exposeInMainWorld('stratosClasses', {
    state: () => ipcRenderer.invoke('classes:state'),
    addon: () => ipcRenderer.invoke('addons:state', 'schoology'),
    install: () => ipcRenderer.invoke('addons:install', 'schoology'),
  });
}

// Stratos' look on your school's Schoology (the Schoology add-on): its styles go in before the
// page draws, its script once the page is there. The page itself stays Schoology's.
// "Classic view" (#stratos-classic) shows Schoology's own look in this tab until you go back.
if (/^https:\/\/[a-z0-9-]+(\.[a-z0-9-]+)*\.schoology\.com\//i.test(location.href) && window === window.top) {
  let w = null;
  try { w = ipcRenderer.sendSync('sc:wrap'); } catch { /* no answer */ }
  if (w?.on) {
    let classic = false;
    try {
      if (location.hash === '#stratos-classic') { sessionStorage.setItem('stratosClassic', '1'); history.replaceState(history.state, '', location.href.replace(/#stratos-classic$/, '')); }
      classic = sessionStorage.getItem('stratosClassic') === '1';
    } catch { /* storage blocked */ }
    if (!classic) {
      if (w.css) webFrame.insertCSS(w.css);
      // Stratos' own colors: the background you picked and this space's color.
      const t = w.theme || {};
      const okColor = (c) => typeof c === 'string' && /^#[0-9a-f]{3,8}$/i.test(c);
      const vars = [okColor(t.bg) && `--sx-bg:${t.bg}`, okColor(t.accent) && `--sx-accent:${t.accent}`].filter(Boolean);
      if (vars.length) webFrame.insertCSS(`:root{${vars.join(';')}}`);
      // Schoology's own look never shows: the page stays blank (your background) until the
      // add-on has built Stratos' look, or for 3 s at most if something goes wrong.
      webFrame.insertCSS(`html:not(.sx-ready) body{opacity:0!important}html{background:${okColor(t.bg) ? t.bg : '#141318'}!important}html.sx-ready body{transition:opacity .16s ease-out}`);
      const reveal = () => document.documentElement.classList.add('sx-ready');
      document.addEventListener('DOMContentLoaded', () => setTimeout(reveal, 3000), { once: true });
      setTimeout(reveal, 8000);
      contextBridge.exposeInMainWorld('stratosClasses', {
        state: () => ipcRenderer.invoke('classes:state'),
        hide: (id, on) => ipcRenderer.invoke('classes:hide', String(id), !!on),
        feed: (data) => ipcRenderer.invoke('classes:feed', data),
        onChange: (fn) => ipcRenderer.on('classes-changed', () => fn()),
      });
      document.addEventListener('DOMContentLoaded', async () => {
        try { const js = await ipcRenderer.invoke('sc:bundle'); if (js) await webFrame.executeJavaScript(js); } catch { /* Schoology's page as it is */ }
      }, { once: true });
    } else if (!/^\/(login|register|api|logout)/.test(location.pathname)) {
      // A small button back to Stratos' look.
      document.addEventListener('DOMContentLoaded', () => {
        const host = document.createElement('div');
        host.id = 'stratos-sc-pill';
        const root = host.attachShadow({ mode: 'closed' });
        root.innerHTML = '<style>button{position:fixed;right:18px;bottom:18px;z-index:2147483646;height:36px;padding:0 15px;border:0;border-radius:18px;background:#131217;color:#eeedf3;font:600 12.5px/1 Inter,system-ui,sans-serif;box-shadow:0 0 0 1px rgba(255,255,255,.12),0 8px 24px -6px rgba(0,0,0,.5);cursor:pointer;transition:transform .3s cubic-bezier(.2,1.3,.4,1)}button:hover{transform:scale(1.05)}</style><button title="Back to Stratos\' look for Schoology">Stratos view</button>';
        root.querySelector('button').onclick = () => { try { sessionStorage.removeItem('stratosClassic'); } catch { /* storage blocked */ } location.reload(); };
        document.body.append(host);
      }, { once: true });
    }
  }
}

// Tiny API for Stratos' own new tab page.
if (location.protocol === 'stratos:') {
  contextBridge.exposeInMainWorld('driftNewtab', {
    navigate: (text) => ipcRenderer.send('newtab:navigate', text),
    info: () => ipcRenderer.invoke('newtab:info'),
    school: () => ipcRenderer.invoke('newtab:school'),
    query: (q) => ipcRenderer.invoke('newtab:query', q),
    suggest: (q) => ipcRenderer.invoke('newtab:suggest', q),
    go: (r) => ipcRenderer.send('newtab:go', r),
  });
}

// Tell the browser when the user copies text, so the island can show what was copied.
// Only in the top frame, and never from password fields.
if (window === window.top && /^(https?|file):/.test(location.href)) {
  document.addEventListener('copy', () => {
    try {
      const el = document.activeElement;
      let text = '';
      if (el && (el.tagName === 'TEXTAREA' || (el.tagName === 'INPUT' && el.type !== 'password'))) {
        text = (el.value || '').slice(el.selectionStart || 0, el.selectionEnd || 0);
      } else if (!(el && el.tagName === 'INPUT')) {
        text = String(window.getSelection() || '');
      }
      if (text.trim()) ipcRenderer.send('drift:copied', text.slice(0, 300));
    } catch { /* never break the page */ }
  }, true);
}

// Where the pointer is, for the island buddy's eyes (coordinates only, throttled; the
// browser converts them to the island's own).
if (window === window.top) {
  let last = 0;
  window.addEventListener('pointermove', (e) => {
    const now = Date.now();
    if (now - last < 33) return;
    last = now;
    ipcRenderer.send('drift:pointer', e.clientX, e.clientY);
  }, { passive: true, capture: true });
}

// Password manager, page side. Runs in every frame of web pages; the browser decides
// which site a frame belongs to, so nothing here can ask for another site's logins.
// - first time a login field is focused: ask the browser to offer a saved login (island)
// - a login form is sent: hand the username + password to the browser to offer saving
// - "Fill" from the island / context menu: the browser sends this frame its login
if (/^https?:/.test(location.href)) {
  const isPw = (el) => el instanceof HTMLInputElement && el.type === 'password';
  const visible = (el) => !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length);
  const TEXTY = new Set(['text', 'email', 'tel', 'url', '']);
  // The username box: the last visible text-like input before the password box.
  const userFieldFor = (pw) => {
    const scope = pw.form || document;
    let best = null;
    for (const i of scope.querySelectorAll('input')) {
      if (i === pw) break;
      if (TEXTY.has(i.type) && visible(i) && !i.disabled && !i.readOnly) best = i;
    }
    return best;
  };
  const hasPw = () => [...document.querySelectorAll('input[type=password]')].some(visible);
  let offered = false;
  document.addEventListener('focusin', (e) => {
    const el = e.target;
    if (offered || !(el instanceof HTMLInputElement)) return;
    const loginy = isPw(el) || (TEXTY.has(el.type) && /user|email|login|account|identifier/i.test(`${el.name} ${el.id} ${el.autocomplete}`));
    if (loginy && hasPw()) { offered = true; ipcRenderer.send('pw:focus'); }
  }, true);

  const setValue = (el, v) => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, v);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  };
  ipcRenderer.on('pw:fill', (_e, cred) => {
    const a = document.activeElement;
    const pw = isPw(a) && visible(a) ? a : [...document.querySelectorAll('input[type=password]')].find(visible);
    if (!pw || !cred) return;
    const u = isPw(a) ? userFieldFor(pw) : (a instanceof HTMLInputElement && TEXTY.has(a.type) ? a : userFieldFor(pw));
    if (u && cred.username) setValue(u, cred.username);
    setValue(pw, cred.password);
    lastSent = `${cred.username}\0${cred.password}`; // already saved: don't offer to save it again
  });

  let lastSent = '';
  const capture = () => {
    const pw = [...document.querySelectorAll('input[type=password]')].find((i) => i.value && visible(i));
    if (!pw) return;
    const u = userFieldFor(pw);
    const sig = `${u ? u.value : ''}\0${pw.value}`;
    if (sig === lastSent) return;
    lastSent = sig;
    ipcRenderer.send('pw:submitted', u ? u.value : '', pw.value);
  };
  document.addEventListener('submit', capture, true);
  document.addEventListener('click', (e) => {
    const b = e.target instanceof Element && e.target.closest('button, input[type=submit], input[type=button], [role=button]');
    if (b) setTimeout(capture, 0);
  }, true);
  document.addEventListener('keydown', (e) => { if (e.key === 'Enter' && isPw(e.target)) capture(); }, true);
}
