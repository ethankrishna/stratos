'use strict';
// Stratos — a Zen-style privacy browser built on Electron (Chromium).
const {
  app, BaseWindow, WebContentsView, ipcMain, session, Menu, clipboard,
  protocol, net, shell, dialog, nativeTheme, nativeImage, ClipboardItem, screen, webContents,
} = require('electron');
const school = require('./school');
const calendar = require('./calendar');
const schoology = require('./schoology');
const addons = require('./addons');
const wsIcons = require('../renderer/wsicons.js');
const passwords = require('./passwords');
const updater = require('./updater');
const importer = require('./importer');
const { Claude } = require('./claude');
const path = require('node:path');
const fs = require('node:fs');
const { pathToFileURL } = require('node:url');

// src/main -> project root, then into src/preload and src/renderer.
const SRC = path.join(__dirname, '..');
const preload = (name) => path.join(SRC, 'preload', `${name}.js`);
const page = (name) => path.join(SRC, 'renderer', name);
const { FiltersEngine, Request } = require('@ghostery/adblocker');
const { parse: parseDomain } = require('tldts');
const { ElectronChromeExtensions } = require('electron-chrome-extensions');
const { installChromeWebStore, uninstallExtension } = require('electron-chrome-web-store');

app.commandLine.appendSwitch('ozone-platform-hint', 'auto');
// Saved passwords and cookies are locked with the system keyring, so the keyring may ask
// to be unlocked once per login. Chromium only picks the keyring by itself on GNOME/KDE;
// on other desktops (Hyprland, Sway…) it would quietly fall back to a fixed key, so the
// Secret Service (GNOME Keyring, KeePassXC, KWallet 6) is asked for by name.
if (process.platform === 'linux' && !app.commandLine.hasSwitch('password-store')) {
  app.commandLine.appendSwitch('password-store', 'gnome-libsecret');
}
// Stratos used to be called Drift (and briefly Strata): the profile folder and the keyring entry that locks
// cookies and saved passwords are named after the app, so the internal name stays "Drift"
// (everything the user sees says Stratos) and existing data keeps working.
app.setName('Drift');
protocol.registerSchemesAsPrivileged([
  { scheme: 'stratos', privileges: { standard: true, secure: true, supportFetchAPI: true } },
  { scheme: 'strata', privileges: { standard: true, secure: true, supportFetchAPI: true } }, // old tabs
  { scheme: 'drift', privileges: { standard: true, secure: true, supportFetchAPI: true } }, // old tabs
]);

const USER = app.getPath('userData');
const STATE_FILE = path.join(USER, 'state.json');
const ENGINE_CACHE = path.join(USER, 'adblock-engine.bin');
const HISTORY_FILE = path.join(USER, 'history.json');
// "Force dark on every site" is a Chromium feature that must be set before startup.
let forceDarkActive = false;
try {
  if (JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')).settings?.forceDark) {
    app.commandLine.appendSwitch('enable-features', 'WebContentsForceDark');
    forceDarkActive = true;
  }
} catch { /* first run */ }

// ---- startup log + graphics fallback -----------------------------------------
// drift.log in the profile folder (%APPDATA%\Stratos on Windows) records startup info and
// errors, so a problem on someone else's computer can be diagnosed from the file.
const LOG_FILE = path.join(USER, 'drift.log');
function dlog(...parts) {
  const line = `${new Date().toISOString()} ${parts.map((p) => (p instanceof Error ? p.stack : typeof p === 'string' ? p : JSON.stringify(p))).join(' ')}\n`;
  try {
    fs.mkdirSync(USER, { recursive: true });
    if (fs.existsSync(LOG_FILE) && fs.statSync(LOG_FILE).size > 512 * 1024) fs.renameSync(LOG_FILE, `${LOG_FILE}.old`);
    fs.appendFileSync(LOG_FILE, line);
  } catch { /* logging must never break the app */ }
}
process.on('uncaughtException', (e) => { dlog('[main] uncaught', e); });
process.on('unhandledRejection', (e) => { dlog('[main] unhandled rejection', e instanceof Error ? e : String(e)); });

// Some graphics drivers (mostly on Windows) leave Chromium's GPU compositor drawing a
// black window. When the GPU process fails, Stratos remembers it and restarts with
// hardware acceleration off. Run with --disable-gpu (or delete the file) to control it.
const NO_GPU_FLAG = path.join(USER, 'gpu-disabled');
const noGpu = fs.existsSync(NO_GPU_FLAG) || process.argv.includes('--disable-gpu');
if (noGpu) app.disableHardwareAcceleration();
app.on('child-process-gone', (_e, d) => {
  dlog('[main] child process gone', { type: d.type, reason: d.reason, exitCode: d.exitCode });
  if (d.type === 'GPU' && !noGpu && d.reason !== 'clean-exit') {
    try { fs.writeFileSync(NO_GPU_FLAG, `GPU process ${d.reason} (exit ${d.exitCode}) on ${new Date().toISOString()}\n`); } catch { /* ignore */ }
    dlog('[main] turning hardware acceleration off and restarting');
    app.relaunch();
    app.exit(0);
  }
});
dlog('[main] start', { version: app.getVersion(), electron: process.versions.electron, platform: process.platform, release: require('os').release(), arch: process.arch, packaged: app.isPackaged, noGpu });

const NEWTAB = 'stratos://newtab/';
const SIDEBAR_COMPACT = 64;

const SEARCH = {
  duckduckgo: { name: 'DuckDuckGo', url: 'https://duckduckgo.com/?q=%s', suggest: 'https://duckduckgo.com/ac/?type=list&q=%s' },
  brave: { name: 'Brave Search', url: 'https://search.brave.com/search?q=%s', suggest: 'https://search.brave.com/api/suggest?q=%s' },
  startpage: { name: 'Startpage', url: 'https://www.startpage.com/do/search?q=%s' },
  google: { name: 'Google', url: 'https://www.google.com/search?q=%s', suggest: 'https://suggestqueries.google.com/complete/search?client=firefox&q=%s' },
};
const WS_COLORS = ['#8b7cf6', '#f2765a', '#3fb6a8', '#e5b94e', '#5aa0f2', '#e06bb3', '#7bc96f'];

// ---------------------------------------------------------------- state
let win = null;
// Set once the window starts closing: from then on, tabs going away is shutdown, not the
// user closing them, so nothing is removed from the saved session.
let quitting = false;
let ui = null;
const tabs = new Map();          // id -> tab
const wcToTab = new Map();       // webContents id -> tab
const tabOf = (wc) => wcToTab.get(wc.id);
let order = [];                  // tab ids, display order
let nextId = 1;
let activeId = null;
let workspaces = [];
let activeWs = null;
const lastActive = {};           // workspace id -> tab id
const closedTabs = [];
const downloads = [];
let settings = {
  search: 'google', sidebar: true, totalBlocked: 0, listsUpdated: 0,
  bg: '#141318', bgGradient: 'soft', darkMode: true, forceDark: false,
  // view
  sidebarWidth: 264, sidebarRight: false, gap: 8, radius: 10,
  collapsedStyle: 'icons', hoverExpand: true, showWinControls: true,
  closeButton: 'hover', newTabPosition: 'end', newTabOpens: 'popup', tabsLayout: 'side',
  // privacy
  blockAds: true, blockCookies: true, stripParams: true, gpc: true,
  // performance / dev
  unloadAfter: 30, devRing: true, suggestions: true, islandMedia: true,
  school: false, schoolSource: 'wilton', schoolIsland: true,
  focusClass: false, focusBreaks: true, classSpaces: false,
  focusSites: ['tiktok.com', 'instagram.com', 'snapchat.com', 'x.com', 'twitter.com', 'facebook.com', 'reddit.com', 'twitch.tv', 'netflix.com', 'discord.com', 'roblox.com', 'pinterest.com'],
  calendars: [], calSchool: true, calAlerts: true,
  ntBg: 'none', ntBgAt: 0, ntDim: 30, ntBlur: false,
  scPromo: true, scPromoAt: 0, scPromoN: 0, scWrap: true,
  passwordsOffer: true, islandBuddy: true, breakEvery: 40,
  buddyShape: 'Ball', buddyEyes: 'Slant', buddyColor: '#f3f2f8', buddyGlow: true,
  // Claude (from Ember): chat or agent, ask before each agent action, send the page's text
  aiMode: 'chat', aiPermission: 'ask', aiIncludePage: true, aiModel: 'default',
};
const isColor = (c) => typeof c === 'string' && /^#[0-9a-f]{6}$/i.test(c);
const isBool = (v) => typeof v === 'boolean';
const intIn = (lo, hi) => (v) => Number.isInteger(v) && v >= lo && v <= hi;
const oneOf = (...xs) => (v) => xs.includes(v);
const SCHEMA = {
  search: (v) => !!SEARCH[v], sidebar: isBool, bg: isColor, bgGradient: oneOf('off', 'soft', 'aurora', 'sunset', 'ocean', 'forest', 'candy'), darkMode: isBool, forceDark: isBool,
  sidebarWidth: intIn(200, 420), sidebarRight: isBool, gap: intIn(0, 24), radius: intIn(0, 24),
  collapsedStyle: oneOf('icons', 'hidden'), hoverExpand: isBool, showWinControls: isBool,
  closeButton: oneOf('hover', 'always'), newTabPosition: oneOf('end', 'next'), newTabOpens: oneOf('popup', 'page'), tabsLayout: oneOf('side', 'top'),
  blockAds: isBool, blockCookies: isBool, stripParams: isBool, gpc: isBool,
  unloadAfter: oneOf(0, 10, 30, 60, 120), devRing: isBool, suggestions: isBool, islandMedia: isBool,
  school: isBool, schoolSource: oneOf('app', 'wilton'), schoolIsland: isBool, passwordsOffer: isBool,
  focusClass: isBool, focusBreaks: isBool, classSpaces: isBool,
  focusSites: (v) => Array.isArray(v) && v.length <= 100 && v.every((h) => typeof h === 'string' && /^[a-z0-9.-]{3,80}$/.test(h)),
  calSchool: isBool, calAlerts: isBool,
  ntBg: oneOf('none', 'image', 'aurora', 'sunset', 'ocean', 'forest', 'candy', 'night'), ntDim: intIn(0, 80), ntBlur: isBool, scPromo: isBool, scWrap: isBool,
  islandBuddy: isBool, breakEvery: oneOf(0, 20, 30, 40, 60),
  buddyShape: oneOf('Ball', 'Cube', 'Pill', 'Hexagon', 'Hex flat'), buddyEyes: oneOf('Slant', 'Dots', 'Squares', 'Sleepy', 'Tall'),
  buddyColor: isColor, buddyGlow: isBool,
  aiMode: oneOf('chat', 'agent'), aiPermission: oneOf('ask', 'auto'), aiIncludePage: isBool, aiModel: oneOf('default', 'opus', 'sonnet', 'haiku'),
};
let extensions = null;
let overlay = false;   // collapsed sidebar temporarily expanded over the page
let menuOpen = false;
let shieldsOff = new Set();      // site hostnames with shields down
let htmlFullscreen = false;
let videoMadeFull = false; // the window went full screen for a video (not by the user)
let engine = null;

const hostOf = (u) => {
  try {
    const h = new URL(u).hostname;
    return h.replace(/^www\./, '');
  } catch { return ''; }
};
const isWeb = (u) => /^(https?|wss?):/i.test(u);
// Glow drawn on the page's own edge for local dev pages. It sits above the page but
// ignores the mouse, and only its opacity animates (cheap: no repainting).
const DEV_CSS = `
html::after {
  content: "" !important; position: fixed !important; inset: 0 !important; z-index: 2147483647 !important;
  pointer-events: none !important; will-change: opacity;
  box-shadow:
    inset 0 0 0 2px rgba(255, 140, 20, .95),
    inset 0 0 14px 4px rgba(255, 150, 30, .75),
    inset 0 0 42px 10px rgba(255, 120, 0, .45),
    inset 0 0 90px 18px rgba(255, 90, 0, .22) !important;
  animation: drift-dev-glow 3.2s ease-in-out infinite !important;
}
@keyframes drift-dev-glow { 0%, 100% { opacity: 1; } 50% { opacity: .6; } }`;
async function applyDevGlow(t) {
  const wc = t.view?.webContents;
  if (!wc) return;
  const want = settings.devRing && (!!devHost(wc.getURL()) || !!t.device);
  if (want && !t.devCssKey) t.devCssKey = await wc.insertCSS(DEV_CSS).catch(() => null);
  else if (!want && t.devCssKey) { wc.removeInsertedCSS(t.devCssKey).catch(() => {}); t.devCssKey = null; }
}
// Local development pages get the glowing "dev" ring.
function devHost(u) {
  try {
    const x = new URL(u);
    if (x.protocol === 'file:') return 'file';
    if (!/^https?:$/.test(x.protocol)) return null;
    const h = x.hostname;
    if (h === 'localhost' || h.endsWith('.localhost') || h === '127.0.0.1' || h === '[::1]' || h === '0.0.0.0'
      || h.endsWith('.local') || h.endsWith('.test') || /^(10|192\.168|172\.(1[6-9]|2\d|3[01]))\./.test(h)) return x.host;
  } catch { /* not a URL */ }
  return null;
}

// ---------------------------------------------------------------- Google sign-in
// Google refuses sign-in from Electron-based browsers ("This browser or app may not be
// secure"), but accepts Firefox. On accounts.google.com only, Stratos presents as Firefox.
const FIREFOX_UA = {
  win32: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:146.0) Gecko/20100101 Firefox/146.0',
  darwin: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:146.0) Gecko/20100101 Firefox/146.0',
}[process.platform] || 'Mozilla/5.0 (X11; Linux x86_64; rv:146.0) Gecko/20100101 Firefox/146.0';
const CH_UA = `"Not:A-Brand";v="8", "Chromium";v="${process.versions.chrome.split('.')[0]}"`;
const CH_PLATFORM = `"${process.platform === 'win32' ? 'Windows' : process.platform === 'darwin' ? 'macOS' : 'Linux'}"`;
const SSO_HOSTS = /^(accounts\.google\.com|accounts\.youtube\.com|appleid\.apple\.com|login\.microsoftonline\.com|login\.live\.com|github\.com)$/i;
const isGoogleSignIn = (u) => /^https:\/\/accounts\.google\.com(\/|$)/i.test(u || '');
let chromeUA = '';
// Keep a page's own user agent in step with the one its requests carry, in tabs and in
// sign-in popups alike: a Firefox header with a Chrome navigator is a giveaway. It's switched
// when a navigation starts; a redirect into Google (sites often bounce through their own URL
// first) can't switch it mid-flight (Electron crashes), so the preload sets the navigator then.
function followGoogleUa(wc) {
  const pick = (url, main) => {
    if (!main) return;
    const want = isGoogleSignIn(url) ? FIREFOX_UA : chromeUA;
    if (want && !wc.isDestroyed() && wc.getUserAgent() !== want) wc.setUserAgent(want);
  };
  wc.on('did-start-navigation', (e) => { if (!e.isSameDocument) pick(e.url, e.isMainFrame); });
  // popups opened from here (Sign in with Google) follow the same rule
  wc.on('did-create-window', (child) => followGoogleUa(child.webContents));
}

// ---------------------------------------------------------------- privacy: tracking params
const TRACKING_PARAMS = new Set([
  'fbclid', 'gclid', 'dclid', 'gbraid', 'wbraid', 'msclkid', 'mc_cid', 'mc_eid', 'yclid',
  'twclid', 'igshid', 'igsh', '_hsenc', '_hsmi', 'mkt_tok', 'oly_anon_id', 'oly_enc_id',
  'vero_id', '_openstat', 'ttclid', 'ref_src', 's_cid', 'si', 'spm', '__s',
]);
function stripTracking(u) {
  try {
    const url = new URL(u);
    let changed = false;
    for (const k of [...url.searchParams.keys()]) {
      // "si" is only a tracker on YouTube/Spotify links; avoid breaking other sites.
      if (k === 'si' && !/(youtube\.com|youtu\.be|spotify\.com)$/.test(url.hostname)) continue;
      if (k.startsWith('utm_') || TRACKING_PARAMS.has(k)) { url.searchParams.delete(k); changed = true; }
    }
    return changed ? url.toString() : u;
  } catch { return u; }
}

// ---------------------------------------------------------------- privacy: ad/tracker engine
async function loadEngine(force = false) {
  try {
    if (!force && fs.existsSync(ENGINE_CACHE)) {
      try {
        engine = FiltersEngine.deserialize(fs.readFileSync(ENGINE_CACHE));
        push();
        const ageDays = (Date.now() - fs.statSync(ENGINE_CACHE).mtimeMs) / 864e5;
        if (ageDays < 3) return;
      } catch { /* cache from an older engine version: rebuild */ }
    }
    const fresh = await FiltersEngine.fromPrebuiltFull((...a) => fetch(...a));
    fs.writeFileSync(ENGINE_CACHE, fresh.serialize());
    engine = fresh;
    settings.listsUpdated = Date.now();
    save();
    if (force) toast({ type: 'success', title: 'Filter lists updated', description: 'Latest ad & tracker lists loaded' });
  } catch (e) {
    console.error('[drift] could not download filter lists:', e.message);
    if (force) toast({ type: 'error', title: 'Could not update filter lists', description: 'Check your connection and try again' });
  }
  push();
}

const TYPE = {
  mainFrame: 'main_frame', subFrame: 'sub_frame', stylesheet: 'stylesheet', script: 'script',
  image: 'image', font: 'font', object: 'object', xhr: 'xmlhttprequest', ping: 'ping',
  cspReport: 'csp_report', media: 'media', webSocket: 'websocket', other: 'other',
};

// The page a request belongs to (for third-party checks and per-site shields).
function topUrlFor(d) {
  const t = wcToTab.get(d.webContentsId);
  if (t) return t.pendingUrl || t.url;
  try { return d.frame?.top?.url || d.referrer || ''; } catch { return d.referrer || ''; }
}

// ---------------------------------------------------------------- site permissions
// Camera, microphone, location, notifications…: a site gets them only once you say so, in a
// popup under the address bar (camera preview, mic level, which device to use). "Allow" is
// remembered for that site; "Block" until Stratos is closed. Sites are keyed by origin
// (scheme://host:port): Chromium sometimes adds a trailing "/", which made Allow never stick.
const PERM_ASK = {
  media: 'use your camera or microphone', geolocation: 'know your location',
  notifications: 'show notifications', 'clipboard-read': 'see what you copy',
  midi: 'use MIDI devices', midiSysex: 'use MIDI devices', openExternal: 'open an app on your computer',
  'display-capture': 'see your screen', 'idle-detection': 'know when you are away',
};
const PERM_FILE = path.join(USER, 'permissions.json');
let permStore = { sites: {}, devices: {} };
try { const j = JSON.parse(fs.readFileSync(PERM_FILE, 'utf8')); if (j && typeof j === 'object') permStore = { sites: j.sites || {}, devices: j.devices || {} }; } catch { /* first run */ }
const permSession = new Map(); // "origin|kind" -> true/false, until Stratos closes
function savePerms() { try { fs.writeFileSync(PERM_FILE, JSON.stringify(permStore)); } catch { /* read-only */ } }
function originOf(u) { try { const x = new URL(u); return /^https?:$/.test(x.protocol) ? x.origin : null; } catch { return null; } }
function permKinds(perm, mediaTypes) {
  if (perm !== 'media') return [perm];
  const m = (mediaTypes || []).filter((x) => x === 'audio' || x === 'video');
  return m.length ? m : ['audio', 'video'];
}
function permState(origin, kind) {
  const k = `${origin}|${kind}`;
  if (permSession.has(k)) return permSession.get(k);
  const v = permStore.sites[origin]?.[kind];
  return v === true ? true : null;
}
function setPerm(origin, kinds, ok, keep) {
  for (const k of kinds) {
    permSession.set(`${origin}|${k}`, ok);
    if (keep && ok) (permStore.sites[origin] ||= {})[k] = true;
  }
  if (keep && ok) savePerms();
}
// One question at a time; a second request from the same site for the same things waits for
// the first answer.
let permView = null;
let permQueue = Promise.resolve();
let permCurrent = null;
function askPermission(req) {
  const run = permQueue.then(() => {
    const st = req.kinds.map((k) => permState(req.origin, k));
    if (st.every((x) => x === true)) return true;
    if (st.some((x) => x === false)) return false;
    return showPermission(req);
  });
  permQueue = run.catch(() => false);
  return run;
}
async function showPermission(req) {
  if (!win || win.isDestroyed()) return false;
  if (!permView) {
    permView = new WebContentsView({ webPreferences: { preload: preload('permission'), sandbox: true, contextIsolation: true } });
    permView.setBackgroundColor('#00000000');
    permView.setVisible(false);
    permView.webContents.loadFile(page('permission.html'));
    await new Promise((r) => permView.webContents.once('did-finish-load', r));
  }
  const host = (() => { try { return new URL(req.origin).host; } catch { return req.origin; } })();
  let what = PERM_ASK[req.perm];
  if (req.perm === 'media') what = req.kinds.length === 2 ? 'use your camera and microphone' : req.kinds[0] === 'video' ? 'use your camera' : 'use your microphone';
  return new Promise((resolve) => {
    const done = (ok, devices) => {
      if (permCurrent?.done !== done) return;
      permCurrent = null;
      permView.setVisible(false);
      req.wc?.isDestroyed?.() || req.wc?.focus?.();
      setPerm(req.origin, req.kinds, ok, req.keep);
      if (ok && devices && req.keep) {
        for (const k of ['audio', 'video']) if (typeof devices[k] === 'string' && devices[k].length < 200) permStore.devices[k] = devices[k];
        savePerms();
      }
      if (ok && devices) for (const t of tabs.values()) if (t.view && !t.view.webContents.isDestroyed()) t.view.webContents.send('media-devices', permStore.devices);
      resolve(ok);
    };
    permCurrent = { done, wc: req.wc };
    // a closed or navigated-away tab can't use the answer
    const gone = () => done(false);
    req.wc?.once?.('destroyed', gone);
    req.wc?.once?.('did-start-navigation', (e) => { if (e?.isMainFrame && !e.isSameDocument) gone(); });
    placePermission(360);
    win.contentView.addChildView(permView); // top-most
    permView.setVisible(true);
    permView.webContents.focus();
    const ws = workspaces.find((w) => w.id === activeWs);
    permView.webContents.send('open', { host, what, perm: req.perm, kinds: req.kinds, devices: permStore.devices, accent: ws?.color || '#8b7cf6', bg: settings.bg, remember: req.keep });
  });
}
function placePermission(h) {
  if (!permView || !win) return;
  const [cw, ch] = win.getContentSize();
  const r = contentRect || { x: 0, y: 0, width: cw, height: ch };
  const w = Math.min(380, r.width - 16);
  permView.setBounds({ x: Math.round(r.x + 10), y: Math.round(r.y + 10), width: w, height: Math.min(Math.round(h), r.height - 20) });
}

function cosmeticsFor(e, url) {
  if (!engine || !settings.blockAds || typeof url !== 'string' || !/^https?:/.test(url)) return null;
  const t = wcToTab.get(e.sender.id);
  const top = t ? (t.pendingUrl || t.url) : url;
  if (shieldsOff.has(hostOf(top))) return null;
  const { hostname, domain } = parseDomain(url);
  try {
    const { styles, scripts } = engine.getCosmeticsFilters({
      url, hostname, domain: domain || hostname,
      getBaseRules: true, getInjectionRules: true, getExtendedRules: false,
      getRulesFromHostname: true, getRulesFromDOM: false,
    });
    // YouTube: network blocking alone already keeps ads out of videos. One of the list's
    // YouTube scriptlets stalls the next video you open (stuck buffering at 0:00), so they stay
    // off there until it's found (see the scriptlet list in the 1.3.71 notes).
    if (/(^|\.)youtube\.com$/.test(hostname)) return { styles, scripts: [] };
    return { styles, scripts };
  } catch { return null; }
}

function setupPrivacy(ses) {
  ses.webRequest.onBeforeRequest((d, cb) => {
    if (!isWeb(d.url)) return cb({});
    if (d.resourceType === 'mainFrame') {
      if (wcToTab.has(d.webContentsId) && focusBlocked(d.url)) return cb({ redirectURL: focusPage(d.url) });
      const clean = settings.stripParams ? stripTracking(d.url) : d.url;
      return cb(clean !== d.url ? { redirectURL: clean } : {});
    }
    if (!engine || !settings.blockAds) return cb({});
    const top = topUrlFor(d);
    if (!top || shieldsOff.has(hostOf(top))) return cb({});
    const { match, redirect } = engine.match(Request.fromRawDetails({
      url: d.url, sourceUrl: top, type: TYPE[d.resourceType] || 'other',
    }));
    if (match || redirect) {
      // Count each blocked URL once per page: some ad scripts retry blocked requests in a loop.
      const t = wcToTab.get(d.webContentsId);
      const seen = t ? t.blockedUrls : null;
      if (!seen || !seen.has(d.url)) {
        if (seen) { seen.add(d.url); t.blocked = seen.size; }
        settings.totalBlocked++;
        push(); save();
      }
      return cb(redirect ? { redirectURL: redirect.dataUrl } : { cancel: true });
    }
    cb({});
  });

  const thirdParty = (d) => {
    if (!settings.blockCookies) return false;
    // Sign-in providers keep their cookies inside other sites ("Sign in with Google" buttons
    // and the hand-back after you sign in), like Brave's and Firefox's login exceptions.
    if (SSO_HOSTS.test(hostOf(d.url))) return false;
    const top = topUrlFor(d);
    if (!top || !isWeb(top) || shieldsOff.has(hostOf(top))) return false;
    const a = parseDomain(d.url).domain;
    const b = parseDomain(top).domain;
    return !!a && !!b && a !== b;
  };

  // Which cookies sites set as Partitioned (by site and name, never their values), so they
  // can be sent back from inside other sites. Kept across restarts.
  const PART_FILE = path.join(USER, 'partitioned-cookies.json');
  const partitioned = new Set();
  try { for (const k of JSON.parse(fs.readFileSync(PART_FILE, 'utf8'))) if (typeof k === 'string') partitioned.add(k); } catch { /* none yet */ }
  let partTimer = null;
  const rememberPartitioned = (host, name) => {
    if (!host || !name || partitioned.has(`${host}|${name}`)) return;
    partitioned.add(`${host}|${name}`);
    while (partitioned.size > 5000) partitioned.delete(partitioned.values().next().value);
    clearTimeout(partTimer);
    partTimer = setTimeout(() => { try { fs.writeFileSync(PART_FILE, JSON.stringify([...partitioned])); } catch { /* read-only */ } }, 1000);
  };

  ses.webRequest.onBeforeSendHeaders((d, cb) => {
    const h = d.requestHeaders;
    if (settings.gpc) h['Sec-GPC'] = '1';
    if (isGoogleSignIn(d.url)) {
      for (const k of Object.keys(h)) if (/^sec-ch-ua/i.test(k) || k.toLowerCase() === 'user-agent') delete h[k];
      h['User-Agent'] = FIREFOX_UA;
    }
    else if (/^https:/.test(d.url) && !Object.keys(h).some((k) => /^sec-ch-ua$/i.test(k))) {
      // Chrome sends these with every secure request, matching navigator.userAgentData;
      // Electron leaves them out once the user agent is changed, which Cloudflare and other
      // bot checks notice ("unsupported browser").
      h['sec-ch-ua'] = CH_UA;
      h['sec-ch-ua-mobile'] = '?0';
      h['sec-ch-ua-platform'] = CH_PLATFORM;
    }
    if (d.resourceType !== 'mainFrame' && thirdParty(d)) {
      // Only cookies the site set as Partitioned go along: they live inside the site you're
      // on and can't follow you to other sites (what Chrome and Brave allow too).
      const host = hostOf(d.url);
      for (const k of Object.keys(h)) {
        if (k.toLowerCase() !== 'cookie') continue;
        const keep = String(h[k]).split(/;\s*/).filter((c) => partitioned.has(`${host}|${c.split('=')[0]}`));
        if (keep.length) h[k] = keep.join('; '); else delete h[k];
      }
    }
    cb({ requestHeaders: h });
  });

  ses.webRequest.onHeadersReceived((d, cb) => {
    if (d.resourceType === 'mainFrame' || !d.responseHeaders || !thirdParty(d)) return cb({});
    const h = d.responseHeaders;
    const host = hostOf(d.url);
    for (const k of Object.keys(h)) {
      if (k.toLowerCase() !== 'set-cookie') continue;
      const keep = [].concat(h[k]).filter((c) => /;\s*partitioned\s*(;|$)/i.test(c) && /;\s*secure\s*(;|$)/i.test(c));
      for (const c of keep) rememberPartitioned(host, String(c).split('=')[0].trim());
      if (keep.length) h[k] = keep; else delete h[k];
    }
    cb({ responseHeaders: h });
  });

  // Cosmetic filtering: element-hiding CSS + scriptlets, fetched by the tab preload.
  // (Once for both sessions. A sync reply goes out the first time returnValue is set, so it's
  // set exactly once, with the answer.)
  if (!setupPrivacy.cosmetics) {
    setupPrivacy.cosmetics = true;
    ipcMain.on('drift:cosmetics', (e, url) => { e.returnValue = cosmeticsFor(e, url); });
  }

  // Permissions: never granted silently. Asked in Stratos' own popup (see askPermission).
  const ALWAYS = new Set(['fullscreen', 'clipboard-sanitized-write', 'pointerLock']);
  const keep = ses.isPersistent(); // private tabs remember nothing
  ses.setPermissionRequestHandler(async (wc, perm, cb, details) => {
    if (ALWAYS.has(perm)) return cb(true);
    if (permView && wc === permView.webContents) return cb(perm === 'media'); // the popup's own preview
    if (!PERM_ASK[perm]) return cb(false);
    const origin = originOf(details.requestingUrl);
    if (!origin) return cb(false);
    const kinds = permKinds(perm, details.mediaTypes);
    const st = kinds.map((k) => permState(origin, k));
    if (st.every((x) => x === true)) return cb(true);
    if (st.some((x) => x === false)) return cb(false);
    const ok = await askPermission({ origin, perm, kinds, wc, keep });
    cb(ok);
  });
  ses.setPermissionCheckHandler((wc, perm, origin, details) => {
    if (ALWAYS.has(perm)) return true;
    if (permView && wc === permView.webContents) return perm === 'media';
    const o = originOf(details?.requestingUrl || origin);
    if (!o) return false;
    if (perm === 'speaker-selection') return permState(o, 'audio') === true;
    if (perm === 'media') {
      const kinds = details?.mediaType === 'audio' || details?.mediaType === 'video' ? [details.mediaType] : ['audio', 'video'];
      return kinds.some((k) => permState(o, k) === true);
    }
    return permState(o, perm) === true;
  });

  // Downloads go straight to ~/Downloads with a unique name.
  ses.on('will-download', (e, item) => {
    const dir = app.getPath('downloads');
    const name = item.getFilename();
    const ext = path.extname(name);
    const base = path.basename(name, ext);
    let p = path.join(dir, name);
    for (let n = 1; fs.existsSync(p); n++) p = path.join(dir, `${base} (${n})${ext}`);
    item.setSavePath(p);
    const d = { id: `${Date.now()}${Math.random()}`, name: path.basename(p), path: p, state: 'progressing', received: 0, total: item.getTotalBytes() };
    downloads.unshift(d);
    downloads.splice(30);
    item.on('updated', (_, state) => { d.state = state; d.received = item.getReceivedBytes(); d.total = item.getTotalBytes(); push(); });
    item.once('done', (_, state) => {
      d.state = state; d.received = d.total; push();
      if (state === 'completed') toast({ type: 'success', title: 'Download complete', description: d.name, button: { title: 'Open', onClick: () => shell.openPath(p) } });
      else if (state === 'interrupted') toast({ type: 'error', title: 'Download failed', description: d.name });
    });
    push();
    toast({ type: 'info', title: 'Downloading', description: d.name });
  });
}

// ---------------------------------------------------------------- tabs
function toUrl(text) {
  text = (text || '').trim();
  if (!text) return null;
  if (/^(https?|file|stratos|strata|drift|about|chrome|data):/i.test(text)) return text;
  if (/^(localhost|\d{1,3}(\.\d{1,3}){3})(:\d+)?(\/|$)/i.test(text)) return `http://${text}`;
  if (!/\s/.test(text) && /^[^\s/?#]+\.[a-z][a-z0-9-]+(:\d+)?([/?#].*)?$/i.test(text)) return `https://${text}`;
  return visitedSite(text) || SEARCH[settings.search].url.replace('%s', encodeURIComponent(text));
}

// A word that starts the name of a site you've been to ("youtube", "git") goes to that site
// instead of a search, like the address bar in Chrome and Firefox. Open tabs and bookmarks
// count more than history; the most-used site wins, then the shortest name.
function visitedSite(text) {
  const q = String(text || '').trim().toLowerCase();
  if (q.length < 2 || /[\s/:?#]/.test(q)) return null;
  const score = new Map();
  const add = (u, w) => {
    let x;
    try { x = new URL(u); } catch { return; }
    if (!/^https?:$/.test(x.protocol)) return;
    if (!x.hostname.replace(/^www\./, '').startsWith(q)) return;
    score.set(x.origin, (score.get(x.origin) || 0) + w);
  };
  for (const h of history) add(h.url, 1);
  for (const b of bookmarks) add(b.url, 5);
  for (const t of tabs.values()) add(t.url, 3);
  let best = null;
  for (const [o, n] of score) {
    if (!best || n > best[1] || (n === best[1] && o.length < best[0].length)) best = [o, n];
  }
  return best ? `${best[0]}/` : null;
}

function createTab({ url: rawUrl = NEWTAB, wsId, pinned = false, title, favicon = null, activate: act = true, lazy = false, index, pinUrl, pinTitle, groupId = null, private: priv = false } = {}) {
  const url = String(rawUrl).replace(/^(drift|strata):\/\//, 'stratos://');
  const t = {
    id: nextId++, url, title: title || (url === NEWTAB ? 'New Tab' : url), favicon,
    wsId: pinned ? null : (wsId ?? activeWs), pinned, loading: false, blocked: 0, blockedUrls: new Set(),
    view: null, canBack: false, canFwd: false, audible: false, muted: false, pendingUrl: null,
    groupId: pinned ? null : groupId, splitWith: null,
    private: !!priv && !pinned,
  };
  if (pinned) { t.pinUrl = pinUrl || url; t.pinTitle = pinTitle || t.title; }
  tabs.set(t.id, t);
  if (index == null || index < 0) order.push(t.id); else order.splice(index, 0, t.id);
  if (!lazy) ensureView(t);
  if (act) activate(t.id);
  push(); save();
  return t;
}

function ensureView(t) {
  if (t.view) return;
  const view = new WebContentsView({
    webPreferences: {
      preload: preload('tab'),
      sandbox: true, contextIsolation: true, nodeIntegrationInSubFrames: true, spellcheck: true,
      plugins: true, // Chromium's built-in PDF viewer
      ...(t.private ? { session: privateSession() } : {}),
    },
  });
  if (typeof view.setBorderRadius === 'function') view.setBorderRadius(settings.radius);
  view.setVisible(false);
  win.contentView.addChildView(view);
  raiseIsland();
  t.view = view;
  const wc = view.webContents;
  wcToTab.set(wc.id, t);
  // split view: clicking into the other half makes it the active tab
  wc.on('focus', () => { const a = tabs.get(activeId); if (a && a.id !== t.id && splitMate(a)?.id === t.id) { activeId = t.id; lastActive[activeWs] = t.id; push(); } });
  t.discarded = false;
  if (!t.private) extensions?.addTab(wc, win);

  followGoogleUa(wc);
  wc.setWindowOpenHandler(({ url, disposition }) => {
    // Real popups (OAuth logins, etc.) keep window.opener; everything else becomes a tab.
    if (disposition === 'new-window') {
      // same protections as a tab: sandboxed, isolated, and the tab preload (which also gives
      // Google sign-in its Firefox navigator, see preload/tab.js)
      return { action: 'allow', overrideBrowserWindowOptions: { autoHideMenuBar: true, width: 520, height: 680, webPreferences: { preload: preload('tab'), sandbox: true, contextIsolation: true, nodeIntegrationInSubFrames: true, ...(t.private ? { session: privateSession() } : {}) } } };
    }
    createTab({ url, wsId: t.wsId ?? activeWs, activate: disposition !== 'background-tab', index: order.indexOf(t.id) + 1, private: t.private });
    return { action: 'deny' };
  });

  const sync = () => {
    t.url = wc.getURL() || t.url;
    t.pendingUrl = null;
    t.canBack = wc.navigationHistory.canGoBack();
    t.canFwd = wc.navigationHistory.canGoForward();
    push(); save();
  };
  wc.on('did-start-navigation', (e, u, inPlace, isMain) => {
    const url = e.url ?? u;
    const main = e.isMainFrame ?? isMain;
    const same = e.isSameDocument ?? inPlace;
    if (main && !same) {
      t.pendingUrl = url; t.blocked = 0; t.blockedUrls.clear(); push();
    }
  });
  wc.on('did-navigate', (_, url) => {
    sync(); recordVisit(t, url); schoologyPromo(t, url);
    if (t.device) { t.emuKey = null; layout(); }   // make sure emulation survived the navigation
  });
  wc.on('did-navigate-in-page', sync);
  wc.on('did-start-loading', () => { t.loading = true; push(); });
  wc.on('dom-ready', () => { t.devCssKey = null; applyDevGlow(t); });
  wc.on('did-stop-loading', () => { t.loading = false; sync(); });
  wc.on('page-title-updated', (_, title) => { t.title = title; updateVisitTitle(t.url, title); push(); save(); });
  wc.on('page-favicon-updated', (_, favs) => {
    t.favicon = favs[0] || null;
    const h = history.find((x) => x.url === t.url);
    if (h && !h.favicon && t.favicon) { h.favicon = t.favicon; saveHistory(); }
    push(); save();
  });
  wc.on('audio-state-changed', (e) => { t.audible = !!e.audible; if (t.audible) t.hadMedia = true; push(); });
  wc.on('context-menu', (_, p) => pageMenu(t, p));
  wc.on('before-input-event', (e, input) => { if (handleKey(input)) e.preventDefault(); });
  wc.on('found-in-page', (_, r) => {
    const f = { active: r.activeMatchOrdinal, total: r.matches };
    ui.webContents.send('found', f);
    if (findOpen && island && !island.webContents.isDestroyed()) island.webContents.send('found', f);
  });
  // A video going full screen fills the window; leaving it only exits full screen if the
  // window wasn't already full screen (or in Split View) before.
  wc.on('enter-html-full-screen', () => { htmlFullscreen = true; videoMadeFull = !win.isFullScreen(); if (videoMadeFull) win.setFullScreen(true); layout(); });
  wc.on('leave-html-full-screen', () => { htmlFullscreen = false; if (videoMadeFull) win.setFullScreen(false); videoMadeFull = false; layout(); });
  wc.on('render-process-gone', () => { t.title = '💥 Tab crashed — reload'; t.loading = false; push(); });
  wc.on('did-fail-load', (_, code, desc, url, isMain) => {
    if (!isMain || code === -3) return; // -3 = aborted (e.g. user navigated away)
    const html = errorPage(url, desc);
    wc.executeJavaScript(`document.open();document.write(${JSON.stringify(html)});document.close();`).catch(() => {});
  });

  wc.loadURL(t.url).catch(() => {});
  layout();
}

function errorPage(url, desc) {
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  return `<!doctype html><title>Can't reach page</title><body style="margin:0;height:100vh;display:grid;place-items:center;font-family:system-ui;background:#18171c;color:#ddd">
  <div style="max-width:460px;text-align:center"><div style="font-size:48px">🌫️</div><h2>Can't reach ${esc(hostOf(url) || url)}</h2>
  <p style="opacity:.6">${esc(desc)}</p><button onclick="location.reload()" style="margin-top:12px;padding:8px 18px;border-radius:8px;border:0;background:#8b7cf6;color:#fff;font-size:14px;cursor:pointer">Try again</button></div>`;
}

function visibleIds() {
  const pinned = order.filter((id) => tabs.get(id).pinned);
  const ws = order.filter((id) => { const t = tabs.get(id); return !t.pinned && t.wsId === activeWs; });
  return [...pinned, ...ws];
}

function activate(id) {
  // Switching tabs ends a find in the buddy (it searched the old tab).
  if (findOpen && id !== activeId) { findOpen = false; activeWc()?.stopFindInPage('clearSelection'); island?.webContents.send('find', false); }
  const t = tabs.get(id);
  if (!t) return;
  if (!t.pinned && t.wsId !== activeWs) activeWs = t.wsId;
  ensureView(t);
  const prev = tabs.get(activeId);
  if (prev) prev.lastUsed = Date.now();
  if (prev && !prev.pinned && prev.id !== id) lastActive[`${activeWs}:prev`] = prev.id; // where closing an Essential goes back to
  activeId = id;
  t.lastUsed = Date.now();
  lastActive[activeWs] = id;
  if (!t.private) extensions?.selectTab(t.view.webContents);
  const mate = splitMate(t);
  if (mate) ensureView(mate);
  for (const o of tabs.values()) {
    if (o.view) o.view.setVisible(o.id === id || o.id === mate?.id);
    if (o.devtoolsView) o.devtoolsView.setVisible(o.id === id);
  }
  raiseIsland();
  pillState();
  layout();
  if (ui && !ui.webContents.isFocused()) t.view.webContents.focus();
  push(); save();
}

function closeTab(id) {
  if (quitting || !win || win.isDestroyed()) return;
  const t = tabs.get(id);
  if (!t) return;
  // Closing an Essential doesn't remove it (only Ctrl+Shift+D or "Remove from Essentials"
  // does): it's unloaded and goes back to the page it was pinned with.
  if (t.pinned) return closeEssential(t);
  const mate = splitMate(t);
  if (mate) { mate.splitWith = null; t.splitWith = null; }
  if (t.url && t.url !== NEWTAB && !t.private) closedTabs.push({ url: t.url, wsId: t.wsId, pinned: t.pinned });
  const idx = order.indexOf(id);
  order.splice(idx, 1);
  tabs.delete(id);
  closeConsole(t);
  const wc = t.view?.webContents;
  if (t.view) win.contentView.removeChildView(t.view);
  if (wc && !wc.isDestroyed()) {
    wcToTab.delete(wc.id);
    if (!t.private) extensions?.removeTab(wc);
    wc.close();
  }
  if (t.private && ![...tabs.values()].some((x) => x.private)) endPrivate();
  if (activeId === id && mate && tabs.has(mate.id)) { activeId = null; activate(mate.id); push(); save(); return; }
  if (activeId === id) {
    const candidates = order.filter((i) => { const o = tabs.get(i); return !o.pinned && o.wsId === activeWs; });
    const next = candidates.find((i) => order.indexOf(i) >= idx) ?? candidates[candidates.length - 1];
    activeId = null;
    if (next != null) activate(next); else createTab();
  }
  push(); save();
}

// ---------------------------------------------------------------- split view
function splitMate(t) {
  const m = t?.splitWith != null ? tabs.get(t.splitWith) : null;
  return m && !m.pinned && !t.pinned && m.wsId === t.wsId ? m : null;
}
// Put two tabs side by side (dragging one tab onto another does this).
function split(aId, bId) {
  const a = tabs.get(aId);
  const b = tabs.get(bId);
  if (!a || !b || a === b || a.pinned || b.pinned) return;
  unsplit(aId, false); unsplit(bId, false);
  a.wsId = b.wsId;
  a.groupId = b.groupId;
  a.splitWith = b.id; b.splitWith = a.id;
  order = order.filter((i) => i !== a.id);
  order.splice(order.indexOf(b.id) + 1, 0, a.id);
  activate(a.id);
}
// Back to one tab: `keep` (if given) stays on screen on its own.
function unsplit(id, show = true) {
  const t = tabs.get(id);
  const m = splitMate(t);
  if (t) t.splitWith = null;
  if (m) m.splitWith = null;
  if (!m) return;
  if (show) { activate(id); }
  push(); save();
}

// ---------------------------------------------------------------- tab groups
const GROUP_COLORS = ['#5aa0f2', '#8b7cf6', '#3fb6a8', '#e5b94e', '#f2765a', '#e06bb3', '#7bc96f', '#a3a3a3'];
let groups = []; // { id, name, color, collapsed }
const groupOf = (id) => groups.find((g) => g.id === id) || null;
function pruneGroups() {
  const used = new Set([...tabs.values()].map((t) => t.groupId).filter(Boolean));
  groups = groups.filter((g) => used.has(g.id));
}
// Join tabs (shift+click to pick them) into a named group; they move together.
function createGroup(ids, name) {
  const list = order.filter((i) => ids.includes(i)).map((i) => tabs.get(i)).filter((t) => t && !t.pinned);
  if (!list.length) return null;
  const g = { id: `g${Date.now().toString(36)}`, name: String(name || '').trim().slice(0, 40) || 'Group', color: GROUP_COLORS[groups.length % GROUP_COLORS.length], collapsed: false };
  groups.push(g);
  const ws = list[0].wsId;
  for (const t of list) { t.groupId = g.id; t.wsId = ws; }
  // members side by side, where the first one was (a split mate comes along)
  const members = new Set(list.map((t) => t.id));
  for (const t of list) { const m = splitMate(t); if (m) { members.add(m.id); m.groupId = g.id; m.wsId = ws; } }
  const at = order.findIndex((i) => members.has(i));
  const moved = order.filter((i) => members.has(i));
  order = order.filter((i) => !members.has(i));
  order.splice(Math.min(at, order.length), 0, ...moved);
  pruneGroups(); push(); save();
  return g;
}
function groupTabs(gid) { return order.map((i) => tabs.get(i)).filter((t) => t.groupId === gid); }
function ungroup(gid) { for (const t of groupTabs(gid)) t.groupId = null; pruneGroups(); push(); save(); }
function closeGroup(gid) { for (const t of groupTabs(gid)) closeTab(t.id); pruneGroups(); push(); save(); }
// A group's tabs move to a new workspace named after it.
function groupToWorkspace(gid) {
  const g = groupOf(gid);
  if (!g) return;
  const ws = { id: `w${Date.now()}`, name: g.name, icon: 'folder', color: g.color };
  workspaces.push(ws);
  for (const t of groupTabs(gid)) { t.wsId = ws.id; t.groupId = null; }
  pruneGroups();
  switchWorkspace(ws.id);
  toast({ type: 'success', title: `"${g.name}" is its own workspace now`, duration: 2500 });
}
function groupMenu(gid) {
  const g = groupOf(gid);
  if (!g) return;
  const n = groupTabs(gid).length;
  Menu.buildFromTemplate([
    { label: 'Rename Group', click: () => ui.webContents.send('group-rename', gid) },
    { label: 'Color', submenu: GROUP_COLORS.map((c, i) => ({ label: ['Blue', 'Purple', 'Teal', 'Yellow', 'Orange', 'Pink', 'Green', 'Grey'][i], type: 'radio', checked: g.color === c, click: () => { g.color = c; push(); save(); } })) },
    { label: g.collapsed ? 'Expand Group' : 'Collapse Group', click: () => { g.collapsed = !g.collapsed; push(); save(); } },
    { type: 'separator' },
    { label: 'Open in New Workspace', click: () => groupToWorkspace(gid) },
    { label: 'Ungroup', click: () => ungroup(gid) },
    { label: `Close ${n} Tab${n === 1 ? '' : 's'}`, click: () => closeGroup(gid) },
  ]).popup({ window: win, callback: () => ui.webContents.send('menu-closed') });
}

function closeEssential(t) {
  if (activeId === t.id) {
    const others = order.filter((i) => { const o = tabs.get(i); return !o.pinned && o.wsId === activeWs; });
    const back = tabs.get(lastActive[`${activeWs}:prev`]);
    const next = back && !back.pinned && back.wsId === activeWs ? back.id : others[others.length - 1];
    if (next != null) activate(next); else createTab();
  }
  closeConsole(t);
  if (t.view) {
    const wc = t.view.webContents;
    wcToTab.delete(wc.id);
    win.contentView.removeChildView(t.view);
    if (!wc.isDestroyed()) { if (!t.private) extensions?.removeTab(wc); wc.close(); }
    t.view = null;
  }
  if (t.pinUrl) { t.url = t.pinUrl; if (t.pinTitle) t.title = t.pinTitle; }
  t.loading = false; t.audible = false;
  push(); save();
}

function switchWorkspace(wsId) {
  if (!workspaces.find((w) => w.id === wsId)) return;
  activeWs = wsId;
  const last = tabs.get(lastActive[wsId]);
  if (last && (last.pinned || last.wsId === wsId)) return activate(last.id);
  const first = order.find((i) => tabs.get(i).wsId === wsId);
  if (first != null) activate(first); else createTab({ wsId });
}

function addWorkspace(rename = true) {
  const n = workspaces.length;
  const ws = { id: `w${Date.now()}`, name: `Space ${n + 1}`, icon: ['home', 'briefcase', 'game', 'book', 'music', 'flask', 'rocket'][n % 7], color: WS_COLORS[n % WS_COLORS.length] };
  workspaces.push(ws);
  if (!rename) { push(); save(); return; }
  switchWorkspace(ws.id);
  ui.webContents.send('ws-rename');
}

function deleteWorkspace(wsId) {
  if (workspaces.length <= 1) return;
  for (const id of [...order]) if (tabs.get(id)?.wsId === wsId) {
    const t = tabs.get(id);
    if (t.view) { wcToTab.delete(t.view.webContents.id); win.contentView.removeChildView(t.view); t.view.webContents.close(); }
    tabs.delete(id);
    order = order.filter((i) => i !== id);
  }
  workspaces = workspaces.filter((w) => w.id !== wsId);
  if (activeWs === wsId) { activeId = null; switchWorkspace(workspaces[0].id); }
  push(); save();
}

let contentRect = null;
const TOP_BAR = 92;        // height of the two rows above the page with tabs on top
const ESS_BAR = 32;        // the essentials row under them (a bookmarks bar), when there are any
const topBarH = () => TOP_BAR + ([...tabs.values()].some((t) => t.pinned) ? ESS_BAR : 0);
const TOP_DRAWER = 300;    // width of the drawer that slides in from the left in that layout
const PANE_HEAD = 30;      // header above each tab in split view
let topDrawer = false;
let currentPanes = [];
let lastPanes = '[]';
let sbAnim = null;   // sidebar width while animating
function sidebarSpace() {
  if (sbAnim != null) return sbAnim;
  if (settings.sidebar || overlay) return settings.sidebarWidth;
  return settings.collapsedStyle === 'icons' ? SIDEBAR_COMPACT : Math.max(settings.gap, 6);
}
// Spring the page edge to its new spot over ~220ms (easeOutBack overshoots a little).
let animTimer = null;
function animateLayout() {
  clearInterval(animTimer);
  const from = contentRect ? (settings.sidebarRight ? win.getContentBounds().width - contentRect.x - contentRect.width : contentRect.x) : null;
  sbAnim = null;
  const to = sidebarSpace();
  if (from == null || from === to) { layout(); return; }
  const start = Date.now();
  const D = 240;
  const ease = (x) => 1 - (1 - x) ** 3; // ease-out, no overshoot (the page edge shouldn't wobble)
  animTimer = setInterval(() => {
    const k = Math.min(1, (Date.now() - start) / D);
    sbAnim = Math.round(from + (to - from) * ease(k));
    layout();
    if (k >= 1) { clearInterval(animTimer); sbAnim = null; layout(); }
  }, 16);
}
function layout() {
  if (!win || win.isDestroyed()) return;
  const { width, height } = win.getContentBounds();
  const g = settings.gap;
  const right = settings.sidebarRight;
  const full = settings.sidebarWidth;
  // Space the sidebar takes from the page: full, a favicon strip, or just an edge to hover.
  const sb = sidebarSpace();
  ui.setBounds({ x: 0, y: 0, width, height });
  const left = right ? g : sb;
  const rightGap = right ? sb : g;
  let b;
  if (htmlFullscreen) b = { x: 0, y: 0, width, height };
  else if (settings.tabsLayout === 'top') {
    // Tabs on top: two rows (tabs, then the toolbar) above the page; the drawer (panels,
    // media, downloads, history) slides in from the left and the page moves over for it.
    const dw = topDrawer ? TOP_DRAWER : 0;
    const tb = topBarH();
    b = { x: g + dw, y: tb, width: Math.max(0, width - g * 2 - dw), height: Math.max(0, height - tb - g) };
  } else b = { x: left, y: g, width: Math.max(0, width - left - rightGap), height: Math.max(0, height - g * 2) };
  placeSidePanel(b);
  if (sidePanel && !htmlFullscreen) b = { ...b, width: Math.max(0, b.width - sidePanelWidth(b) - Math.max(g, 6)) };
  contentRect = b;
  const t = tabs.get(activeId);
  const mate = splitMate(t);
  let panes = [];
  if (t?.view && mate && !htmlFullscreen) {
    // Split view: the two tabs side by side, each under a slim header the sidebar draws.
    ensureView(mate);
    const [l, r] = order.indexOf(t.id) < order.indexOf(mate.id) ? [t, mate] : [mate, t];
    const gap = Math.max(g, 6);
    const w = Math.floor((b.width - gap) / 2);
    const rects = [{ x: b.x, w }, { x: b.x + w + gap, w: b.width - w - gap }];
    [l, r].forEach((x, i) => {
      x.view.setBounds({ x: rects[i].x, y: b.y + PANE_HEAD, width: rects[i].w, height: Math.max(0, b.height - PANE_HEAD) });
      if (typeof x.view.setBorderRadius === 'function') x.view.setBorderRadius(settings.radius);
      x.view.setVisible(true);
      panes.push({ id: x.id, x: rects[i].x, y: b.y, w: rects[i].w, h: PANE_HEAD });
    });
  } else if (t?.view) {
    let pageArea = b;
    if (t.devtoolsView && !htmlFullscreen) {
      const consoleH = Math.round(b.height * 0.38);
      pageArea = { ...b, height: b.height - consoleH - 6 };
      t.devtoolsView.setBounds({ x: b.x, y: b.y + pageArea.height + 6, width: b.width, height: consoleH });
    }
    let pb = pageArea;
    let scale = 1;
    const d = t.device && DEVICES[t.device];
    if (d && !htmlFullscreen) {
      const [dw, dh] = t.rotated ? [d.h, d.w] : [d.w, d.h];
      // Fill the available space (small breathing room), even if that means zooming in.
      scale = Math.min(1.75, (pageArea.width - 16) / dw, (pageArea.height - 16) / dh);
      const w = Math.round(dw * scale);
      const h = Math.round(dh * scale);
      pb = { x: pageArea.x + Math.round((pageArea.width - w) / 2), y: pageArea.y + Math.round((pageArea.height - h) / 2), width: w, height: h };
    }
    t.view.setBounds(pb);
    if (typeof t.view.setBorderRadius === 'function') t.view.setBorderRadius(htmlFullscreen ? 0 : d ? Math.round(36 * scale) : settings.radius);
    applyDevice(t, scale);
  }
  const pk = JSON.stringify(panes);
  if (pk !== lastPanes) { lastPanes = pk; currentPanes = panes; push(); }
  placeIsland();
  if (snipOpen() && tabs.get(activeId)?.view) snip.setBounds(tabs.get(activeId).view.getBounds());
}

// ---------------------------------------------------------------- UI sync + persistence
let pushTimer = null;
function push() {
  if (pushTimer) return;
  pushTimer = setTimeout(() => {
    pushTimer = null;
    // Pinning the first essential (or unpinning the last) adds or removes the bar's row.
    if (settings.tabsLayout === 'top' && contentRect && !htmlFullscreen && contentRect.y !== topBarH()) layout();
    if (ui && !ui.webContents.isDestroyed()) ui.webContents.send('state', snapshot());
    claudeTheme();
  }, 16);
}

function snapshot() {
  const a = tabs.get(activeId);
  const host = a && isWeb(a.url) ? hostOf(a.url) : '';
  return {
    tabs: order.map((id) => {
      const t = tabs.get(id);
      return { id, title: t.title, url: t.url === NEWTAB ? '' : t.url, favicon: t.favicon || (t.pinned && !t.view ? cachedFavicon(t.url) : null), wsId: t.wsId, pinned: t.pinned, pinTitle: t.pinned ? t.pinTitle || null : null, loading: t.loading, audible: t.audible, muted: t.muted, hadMedia: !!t.hadMedia && !!t.view, discarded: !t.view, groupId: t.groupId || null, splitWith: splitMate(t)?.id ?? null, private: !!t.private };
    }),
    activeId, activeWs, workspaces,
    sidebar: settings.sidebar, search: settings.search, searchEngines: Object.fromEntries(Object.entries(SEARCH).map(([k, v]) => [k, v.name])),
    totalBlocked: settings.totalBlocked, listsUpdated: settings.listsUpdated, engineReady: !!engine,
    host, shieldsUp: !shieldsOff.has(host), blocked: a?.blocked || 0, privateActive: !!a?.private,
    canBack: !!a?.canBack, canFwd: !!a?.canFwd,
    downloads,
    ...settings, forceDarkActive, overlay,
    dev: settings.devRing && a ? devHost(a.url) : null, contentRect,
    groups, panes: currentPanes, sidePanel: sidePanel ? { id: sidePanel.id, name: sidePanel.name, rect: sidePanel.head } : null, extSide: extSideIds(), topDrawer, topBar: topBarH(), topDrawerW: TOP_DRAWER,
  };
}

let saveTimer = null;
let stateWritten = false; // the final save on close; later saves would only lose tabs
function save() {
  if (saveTimer || quitting) return;
  saveTimer = setTimeout(() => { saveTimer = null; writeState(); }, 1000);
}
function writeState() {
  if (stateWritten) return;
  try {
    // Private tabs are never written down.
    const kept = order.filter((id) => !tabs.get(id).private);
    const data = {
      workspaces, activeWs, activeIndex: kept.indexOf(activeId),
      tabs: kept.map((id) => { const t = tabs.get(id); const m = splitMate(t); const mi = m ? kept.indexOf(m.id) : -1; return { url: t.url, title: t.title, favicon: t.favicon, wsId: t.wsId, pinned: t.pinned, pinUrl: t.pinUrl, pinTitle: t.pinTitle, groupId: t.groupId || null, split: mi >= 0 ? mi : null }; }),
      groups,
      settings: { ...settings, shieldsOff: [...shieldsOff] },
    };
    fs.mkdirSync(USER, { recursive: true });
    fs.writeFileSync(`${STATE_FILE}.tmp`, JSON.stringify(data));
    fs.renameSync(`${STATE_FILE}.tmp`, STATE_FILE);
  } catch (e) { console.error('[drift] save failed:', e.message); }
}
function restoreState() {
  let data = null;
  try { data = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); } catch { /* first run */ }
  if (data?.settings) {
    const { shieldsOff: off, ...rest } = data.settings;
    settings = { ...settings, ...rest };
    if (!('islandBuddy' in rest)) settings.schoolIsland = true; // class pill is on by default since the buddy
    shieldsOff = new Set(off || []);
    migrateSchoolSource();
  }
  applyTheme();
  workspaces = data?.workspaces?.length ? data.workspaces : [{ id: 'w1', name: 'Home', icon: 'home', color: WS_COLORS[0] }];
  // Workspace icons are line icons now: older emoji icons become the closest one.
  for (const w of workspaces) w.icon = wsIcons.nameOf(w.icon);
  activeWs = workspaces.find((w) => w.id === data?.activeWs)?.id || workspaces[0].id;
  groups = Array.isArray(data?.groups) ? data.groups.filter((g) => g && g.id) : [];
  const made = [];
  for (const t of data?.tabs || []) {
    if (!t.pinned && !workspaces.find((w) => w.id === t.wsId)) { made.push(null); continue; }
    made.push(createTab({ ...t, activate: false, lazy: true }));
  }
  (data?.tabs || []).forEach((t, i) => {
    const a = made[i];
    const b = t.split != null ? made[t.split] : null;
    if (a && b && !a.pinned && !b.pinned) { a.splitWith = b.id; b.splitWith = a.id; }
  });
  pruneGroups();
  const active = order[data?.activeIndex];
  if (active != null) activate(active); else switchWorkspace(activeWs);
  if (!data) createTab({ url: 'stratos://welcome/' }); // first run: the setup
}

// ---------------------------------------------------------------- history
let history = [];
try { history = JSON.parse(fs.readFileSync(HISTORY_FILE, 'utf8')); } catch { /* none yet */ }
let historyTimer = null;
function saveHistory() {
  if (historyTimer) return;
  historyTimer = setTimeout(() => {
    historyTimer = null;
    try { fs.writeFileSync(HISTORY_FILE, JSON.stringify(history)); } catch { /* ignore */ }
  }, 3000);
}
function recordVisit(t, url) {
  if (!isWeb(url) || t.private) return;
  const last = history[0];
  if (last && last.url === url && Date.now() - last.time < 60000) return;
  history.unshift({ url, title: t.title || url, favicon: t.favicon, time: Date.now() });
  if (history.length > 5000) history.length = 5000;
  saveHistory();
}
function updateVisitTitle(url, title) {
  const h = history.find((x) => x.url === url);
  if (h && Date.now() - h.time < 10 * 60000) { h.title = title; saveHistory(); }
}
function queryHistory(q) {
  q = (q || '').toLowerCase().trim();
  const out = [];
  for (const h of history) {
    if (!q || h.url.toLowerCase().includes(q) || (h.title || '').toLowerCase().includes(q)) out.push(h);
    if (out.length >= 200) break;
  }
  return out;
}

// ---------------------------------------------------------------- memory: unload idle tabs
// Background tabs that haven't been used for a while are unloaded (their page process
// is closed) and reload when you click them, like Chrome's Memory Saver.
function discardTab(t) {
  if (!t.view || t.id === activeId || t.devtoolsView) return;
  const wc = t.view.webContents;
  t.url = wc.getURL() || t.url;
  t.device = null; t.emuKey = null; t.emuUa = null;
  wcToTab.delete(wc.id);
  win.contentView.removeChildView(t.view);
  if (!t.private) extensions?.removeTab(wc);
  wc.close();
  t.view = null;
  t.loading = false;
  t.audible = false;
  push();
}
setInterval(() => {
  if (!settings.unloadAfter) return;
  const cutoff = Date.now() - settings.unloadAfter * 60000;
  for (const t of tabs.values()) {
    if (t.view && t.id !== activeId && !t.audible && (t.lastUsed || 0) < cutoff) discardTab(t);
  }
}, 60000);

// ---------------------------------------------------------------- media controls
const MEDIA_JS = (action) => `(() => {
  const els = [...document.querySelectorAll('video, audio')];
  const m = els.find((x) => !x.paused) || els.find((x) => x.currentTime > 0) || els[0];
  const meta = navigator.mediaSession && navigator.mediaSession.metadata;
  if (m) {
    const a = ${JSON.stringify(action)};
    if (a === 'toggle') m.paused ? m.play() : m.pause();
    if (a === 'back') m.currentTime = Math.max(0, m.currentTime - 10);
    if (a === 'forward') m.currentTime = Math.min(m.duration || 1e9, m.currentTime + 10);
    if (a === 'prev') { const b = document.querySelector('.ytp-prev-button, [data-testid="control-button-skip-back"]'); if (b && m.currentTime < 3) b.click(); else m.currentTime = 0; }
    if (a === 'next') { const b = document.querySelector('.ytp-next-button, [data-testid="control-button-skip-forward"]'); if (b) b.click(); else m.currentTime = m.duration || m.currentTime; }
  }
  return {
    has: !!m, paused: m ? m.paused : true, time: m ? m.currentTime : 0, duration: m && isFinite(m.duration) ? m.duration : 0,
    title: meta && meta.title || '', artist: meta && meta.artist || '',
    art: meta && meta.artwork && meta.artwork.length ? meta.artwork[meta.artwork.length - 1].src : '',
  };
})()`;
async function mediaInfo(action = 'info') {
  const out = [];
  for (const id of order) {
    const t = tabs.get(id);
    if (!t.view || !(t.hadMedia || t.audible)) continue;
    const info = await t.view.webContents.executeJavaScript(MEDIA_JS(id === action.id ? action.do : 'info'), true).catch(() => null);
    if (info?.has || t.audible) out.push({ id, tabTitle: t.title, favicon: t.favicon, host: hostOf(t.url), muted: t.muted, audible: t.audible, ...info });
  }
  return out;
}

// ---------------------------------------------------------------- Ctrl+T search overlay
let palette = null;
function paletteOpen() { return !!palette && palette.getVisible(); }
async function openPalette() {
  if (!palette) {
    palette = new WebContentsView({
      webPreferences: { preload: preload('palette'), sandbox: true, contextIsolation: true },
    });
    palette.setBackgroundColor('#00000000');
    palette.setVisible(false);
    palette.webContents.loadFile(page('palette.html'));
    palette.webContents.on('before-input-event', (e, input) => {
      if (input.type === 'keyDown' && (input.control || input.meta) && ['t', 'l'].includes(input.key.toLowerCase())) e.preventDefault();
      else if (input.key !== 'Escape' && handleKey(input)) e.preventDefault();
    });
    palette.webContents.on('blur', () => setTimeout(() => { if (paletteOpen() && !palette.webContents.isFocused()) closePalette(); }, 50));
    await new Promise((r) => palette.webContents.once('did-finish-load', r));
  }
  if (paletteOpen()) return;
  // Snapshot of the page to show blurred behind the box (native views can't be CSS-blurred).
  let shot = null;
  const wc = activeWc();
  if (wc && contentRect) {
    try {
      const img = await wc.capturePage();
      shot = img.resize({ width: Math.max(1, Math.round(img.getSize().width / 3)) }).toJPEG(70).toString('base64');
    } catch { /* page not paintable */ }
  }
  const { width, height } = win.getContentBounds();
  palette.setBounds({ x: 0, y: 0, width, height });
  win.contentView.addChildView(palette);   // top-most
  palette.setVisible(true);
  palette.webContents.focus();
  const ws = workspaces.find((w) => w.id === activeWs);
  palette.webContents.send('open', {
    shot: shot && `data:image/jpeg;base64,${shot}`, rect: contentRect, radius: settings.radius,
    accent: ws?.color, bg: settings.bg, search: SEARCH[settings.search].name,
    top: topSites(), recent: recentSites(),
  });
}
function closePalette() {
  if (!paletteOpen()) return;
  palette.setVisible(false);
  activeWc()?.focus();
}
function topSites() {
  const by = new Map();
  for (const h of history.slice(0, 3000)) {
    let origin;
    try { origin = new URL(h.url).origin; } catch { continue; }
    const e = by.get(origin) || { url: `${origin}/`, title: hostOf(h.url), favicon: h.favicon, n: 0 };
    e.n++;
    if (!e.favicon && h.favicon) e.favicon = h.favicon;
    by.set(origin, e);
  }
  return [...by.values()].sort((a, b) => b.n - a.n).slice(0, 8);
}
function recentSites() {
  const seen = new Set();
  const out = [];
  for (const h of history) {
    if (seen.has(h.url)) continue;
    seen.add(h.url);
    out.push({ url: h.url, title: h.title, favicon: h.favicon });
    if (out.length >= 6) break;
  }
  return out;
}
// A site's icon for the address-bar lists: from an open tab or history (what the site itself
// declared), else the site's own /favicon.ico. Never a third-party icon service.
function faviconFor(u) {
  let host;
  try { const x = new URL(u); if (!/^https?:$/.test(x.protocol)) return null; host = x.hostname; } catch { return null; }
  for (const t of tabs.values()) { try { if (t.favicon && new URL(t.url).hostname === host) return t.favicon; } catch { /* skip */ } }
  for (const h of history) { try { if (h.favicon && new URL(h.url).hostname === host) return h.favicon; } catch { /* skip */ } }
  return `https://${host}/favicon.ico`;
}
// A site you've been to whose main name is exactly this word ("wikipedia" -> en.wikipedia.org).
function siteNamed(text) {
  const w = String(text || '').trim().toLowerCase().replace(/\s+/g, '');
  if (w.length < 3 || !/^[a-z0-9-]+$/.test(w)) return null;
  const urls = [...[...tabs.values()].map((t) => t.url), ...bookmarks.map((x) => x.url), ...history.slice(0, 2000).map((h) => h.url)];
  for (const u of urls) {
    try {
      const x = new URL(u);
      if (!/^https?:$/.test(x.protocol)) continue;
      const parts = x.hostname.split('.');
      if (parts.length >= 2 && parts[parts.length - 2] === w) return x.origin;
    } catch { /* skip */ }
  }
  return null;
}
// faviconFor, remembered for a minute (the sidebar asks on every update).
const favCache = new Map();
function cachedFavicon(u) {
  const hit = favCache.get(u);
  if (hit && Date.now() - hit.at < 60000) return hit.v;
  const v = faviconFor(u);
  favCache.set(u, { v, at: Date.now() });
  if (favCache.size > 200) favCache.delete(favCache.keys().next().value);
  return v;
}
// Search suggestions as rows: a suggestion that names a site you've been to gets its icon.
async function suggestRows(q) {
  return (await fetchSuggestions(q)).map((text) => {
    const site = visitedSite(text) || siteNamed(text);
    return { text, favicon: site ? faviconFor(site) : null };
  });
}

async function fetchSuggestions(q) {
  const eng = SEARCH[settings.search];
  if (!settings.suggestions || !eng.suggest || !q.trim() || /^[a-z]+:\/\//i.test(q)) return [];
  try {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 1500);
    const res = await net.fetch(eng.suggest.replace('%s', encodeURIComponent(q)), { signal: ctl.signal, credentials: 'omit' });
    clearTimeout(timer);
    const data = await res.json();
    const list = Array.isArray(data) ? data[1] : [];
    return (list || []).filter((x) => typeof x === 'string').slice(0, 5);
  } catch { return []; }
}
async function paletteQuery(q) {
  const ql = q.toLowerCase().trim();
  const results = [];
  // "? question" or "@claude question" asks Claude first; any text can be asked at the end.
  const claudeQ = q.match(/^\s*(?:\?|@claude)\s*([\s\S]*)/i);
  if (claudeQ) {
    results.push({ type: 'claude', value: claudeQ[1].trim(), title: claudeQ[1].trim() || 'Ask Claude…', hint: 'Ask Claude' });
    return results;
  }
  const looksUrl = toUrl(q) && !toUrl(q).startsWith(SEARCH[settings.search].url.split('%s')[0]);
  const site = visitedSite(q);
  // "scho…" goes straight to your school's Schoology (with Stratos' look when that's on).
  if (ql.length >= 3 && 'schoology'.startsWith(ql)) {
    const h = schoology.host();
    results.push({ type: 'schoology', value: 'schoology', title: 'Schoology', url: h ? `https://${h}/home` : undefined, favicon: faviconFor(`https://${h || 'app.schoology.com'}/`), hint: 'Open' });
  }
  if (looksUrl) results.push({ type: 'url', value: toUrl(q), title: site ? hostOf(site) : q, url: site || undefined, favicon: faviconFor(site || toUrl(q)), hint: 'Visit' });
  results.push({ type: 'search', value: q, title: q, hint: `Search ${SEARCH[settings.search].name}` });
  for (const id of order) {
    const t = tabs.get(id);
    if (t.url === NEWTAB) continue;
    if (t.title.toLowerCase().includes(ql) || t.url.toLowerCase().includes(ql)) {
      results.push({ type: 'tab', value: id, title: t.title, url: t.url, favicon: t.favicon || faviconFor(t.url), hint: 'Switch to tab' });
    }
    if (results.length > 6) break;
  }
  const seen = new Set();
  if (ql) {
    let n = 0;
    for (const b of bookmarks) {
      if (n >= 4) break;
      if (!(b.title.toLowerCase().includes(ql) || b.url.toLowerCase().includes(ql))) continue;
      if ([...tabs.values()].some((t) => t.url === b.url)) continue;
      seen.add(b.url); n++;
      results.push({ type: 'url', value: b.url, title: b.title, url: b.url, favicon: faviconFor(b.url), hint: 'Bookmark' });
    }
  }
  for (const h of queryHistory(q)) {
    if (seen.has(h.url) || [...tabs.values()].some((t) => t.url === h.url)) continue;
    seen.add(h.url);
    results.push({ type: 'url', value: h.url, title: h.title, url: h.url, favicon: h.favicon || faviconFor(h.url), hint: 'History' });
    if (seen.size >= 5) break;
  }
  if (ql.length > 1 && !looksUrl && !inPrivate()) results.push({ type: 'claude', value: q.trim(), title: q.trim(), hint: 'Ask Claude' });
  return results;
}

// ---------------------------------------------------------------- school schedule
// Stratos keeps its own copy of the schedule (school.json), started from the built-in Wilton
// bell schedule and filled in from PowerSchool or by hand. Nothing else is read live.
const SCHOOL_FILE = path.join(USER, 'school.json');
let schoolCache = { key: '', data: null };
function schoolFile() { return SCHOOL_FILE; }
// Older versions could read the School Schedule app's file live: copy it once, then never again.
function migrateSchoolSource() {
  if (settings.schoolSource !== 'app') return;
  try {
    const raw = JSON.parse(fs.readFileSync(school.appDataFile(), 'utf8'));
    writeSchool(school.normalize(raw));
  } catch { /* app gone: Stratos' copy (or the Wilton preset) it is */ }
  settings.schoolSource = 'wilton';
  save();
}
function schoolData() {
  const file = schoolFile();
  let mtime = 0;
  try { mtime = fs.statSync(file).mtimeMs; } catch { /* not there yet */ }
  const key = `${file}:${mtime}`;
  if (schoolCache.key !== key) {
    let raw = null;
    try { raw = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* missing or unreadable */ }
    if (!raw && file === SCHOOL_FILE) raw = seedSchool();
    schoolCache = { key, data: school.normalize(raw) };
    // Saved before Advisory moved to Thursdays: keep the converted copy.
    if (raw?.school?.name === 'Wilton High School' && !(raw.school.wiltonRev >= school.WILTON_REV) && file === SCHOOL_FILE) {
      try { writeSchool(schoolCache.data); schoolCache.key = `${file}:${fs.statSync(file).mtimeMs}`; } catch { /* read-only */ }
    }
  }
  return schoolCache.data;
}
function seedSchool() {
  const raw = school.normalize(school.wilton());
  writeSchool(raw);
  return raw;
}
function writeSchool(data) {
  fs.mkdirSync(USER, { recursive: true });
  fs.writeFileSync(SCHOOL_FILE, JSON.stringify(data, null, 2));
  schoolCache.key = '';
}
function schoolState() {
  if (!settings.school) return null;
  try { return school.nowState(schoolData()); } catch (e) { dlog('[school]', e); return null; }
}
// The settings page's editor: class names/colors, days off, and "today is…" (Stratos' copy only).
function schoolEdit(a) {
  const d = schoolData();
  const data = JSON.parse(JSON.stringify(d));
  if (Array.isArray(a.classes)) {
    for (const c of a.classes) {
      const cur = data.classes.find((x) => x.key === c.key);
      if (!cur) continue;
      if (typeof c.name === 'string' && c.name.trim()) cur.name = c.name.trim().slice(0, 40);
      if (isColor(c.colorHex)) cur.colorHex = c.colorHex;
      if (c.lunchWave === 'auto') delete cur.lunchWave;
      else if (c.lunchWave === 'none' || [1, 2, 3, 4, 5].includes(c.lunchWave)) cur.lunchWave = c.lunchWave;
    }
  }
  if (Array.isArray(a.daysOff)) {
    data.school.daysOff = a.daysOff
      .filter((r) => /^\d{4}-\d{2}-\d{2}$/.test(r.start) && (!r.end || /^\d{4}-\d{2}-\d{2}$/.test(r.end)))
      .map((r) => ({ start: r.start, end: r.end && r.end >= r.start ? r.end : r.start, name: String(r.name || '').slice(0, 40) }))
      .slice(0, 200);
  }
  if (typeof a.today === 'string') {
    const n = (data.school.dayLabels || []).indexOf(a.today) + 1;
    if (n > 0) data.school.dayMap = { ...(data.school.dayMap || {}), [school.iso(new Date())]: n };
  }
  writeSchool(data);
  pushSchool();
  return true;
}
function schoolInfo() {
  const data = (() => { try { return schoolData(); } catch { return null; } })();
  return {
    file: SCHOOL_FILE, editable: true, imported: data?.imported || null,
    school: data && { name: data.school.name, dayLabels: data.school.dayLabels || [], daysOff: data.school.daysOff || [] },
    classes: data ? data.classes.map((c) => ({ ...c, guessWave: school.guessWave(c.name) })) : [],
    lunchByClass: !!(data?.school.lunch?.enabled && data.school.lunch.byClass),
    state: schoolState(),
  };
}
let schoolKey = '';
const clockOf = (min) => { const h = Math.floor(min / 60); return `${((h + 11) % 12) + 1}:${String(min % 60).padStart(2, '0')}`; };
// One line about school for the buddy's home card.
function schoolSummary(st) {
  if (!st) return null;
  const day = st.dayLabel ? `${st.dayLabel} day${st.noLunch ? ' (short, no lunch)' : ''}` : '';
  if (st.state === 'in') return `${st.current?.name || 'Class'} until ${clockOf(st.current.end)}${st.next ? ` · then ${st.next.name}` : ' · last class!'}`;
  if (st.state === 'between') return `${st.next?.name || 'Class'} starts at ${clockOf(st.next.start)}`;
  if (st.state === 'before') return `${day ? `${day} · ` : ''}school starts at ${clockOf(st.next.start)} with ${st.next.name}`;
  if (!st.nextDate) return st.state === 'after' ? 'School\'s done for today 🎉' : 'No school today';
  const nd = new Date(`${st.nextDate}T00:00`);
  const tomorrow = school.iso(new Date(Date.now() + 864e5)) === st.nextDate;
  const when = tomorrow ? 'Tomorrow' : nd.toLocaleDateString('en-US', { weekday: 'long' });
  return `${st.state === 'after' ? 'School\'s done for today 🎉' : 'No school today'} · ${when} is ${st.nextLabel ? `a ${st.nextLabel} day` : 'a school day'}${st.nextNoLunch ? ' (short day, no lunch)' : ''}`;
}
async function pushSchool() {
  const st = schoolState();
  const pill = st && settings.schoolIsland && ['in', 'between'].includes(st.state)
    ? { state: st.state, name: (st.state === 'in' ? st.current?.name : st.next?.name) || 'Class', next: st.next?.name || null, seconds: st.seconds, progress: st.progress, dayLabel: st.dayLabel, color: (st.state === 'in' ? st.current?.color : st.next?.color) || null }
    : null;
  const out = st ? { pill, summary: schoolSummary(st), color: (st.current || st.next || st.nextFirst)?.color || null } : null;
  const key = JSON.stringify(out && { ...out, pill: pill && { ...pill, seconds: Math.floor(pill.seconds / 30), progress: 0 } });
  if (key === schoolKey) return;
  schoolKey = key;
  if (!island && !pill) return;
  await ensureIsland();
  island.webContents.send('school', out && { ...out, pill: pill && { ...pill, at: Date.now() } });
}
setInterval(() => { pushSchool(); schoolTick(); pushCalendar(); calendarAlerts(); }, 15000);

// ---------------------------------------------------------------- Schoology import
// Like PowerSchool: open Schoology, wait while you log in, go to the calendar, find its
// iCal (export) link and add it as tasks. The buddy says each step; the page glows while
// Stratos looks.
let scImport = null; // { tabId, host, until, notify, redirected, clicks, scans, busy, said, glow, timer }
const SC_TASKS = {
  wait: { icon: 'wait', text: 'Opening Schoology…' },
  login: { icon: 'key', text: 'Log in to Schoology' },
  open: { icon: 'wait', text: 'Opening your calendar…' },
  scan: { icon: 'scan', text: 'Finding your assignments…' },
  click: { icon: 'key', text: 'Click Export, then Share calendar' },
  opencal: { icon: 'key', text: 'Open Calendar in Schoology' },
};
function schoologyHost(input) {
  let h = String(input || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/[/?#].*$/, '');
  if (h && !/^[a-z0-9.-]+$/.test(h)) return null;
  if (h && !h.includes('.')) h = `${h}.schoology.com`;
  if (h) return h;
  for (const x of history) {
    try { const u = new URL(x.url); if (/\.schoology\.com$/i.test(u.hostname)) return u.hostname; } catch { /* skip */ }
  }
  return school.PRESETS.wilton.schoology;
}
// Looks for the calendar's feed link anywhere on the page (links, the export box, page data);
// if `click` is set and there's none, presses the page's Export button once.
const SC_FIND = (click) => `(() => {
  const RE = /(?:webcals?|https?):\\/\\/[^"'\\s<>\\\\]*\\/calendar\\/feed\\/ical\\/[^"'\\s<>\\\\]+/i;
  const docs = [document];
  for (const f of document.querySelectorAll('iframe')) { try { if (f.contentDocument) docs.push(f.contentDocument); } catch {} }
  for (const d of docs) {
    for (const i of d.querySelectorAll('input, textarea')) { const m = (i.value || '').match(RE); if (m) return { link: m[0] }; }
    const m = d.documentElement.innerHTML.match(RE);
    if (m) return { link: m[0].split(/&quot;|&#3[49];|&#x2[27];|&gt;|&lt;/i)[0].replace(/&amp;/g, '&') };
  }
  if (${click ? 'true' : 'false'}) {
    // Schoology: Export opens a menu, and "Share calendar" in it shows the webcal link.
    const leaf = (re) => [...document.querySelectorAll('a, button, [role=button], [role=menuitem], li, span, div')]
      .filter((x) => re.test((x.textContent || '').trim()) && x.offsetParent !== null && ![...x.children].some((c) => re.test((c.textContent || '').trim())))[0];
    const share = leaf(/^share( this)? calendar$/i);
    if (share) { share.click(); return { clicked: 'share' }; }
    const exp = leaf(/^export( calendar)?$/i) || [...document.querySelectorAll('a, button')].find((x) => /export/i.test(x.getAttribute('title') || '') || /export/i.test(String(x.className || '')));
    if (exp) { exp.click(); return { clicked: 'export' }; }
  }
  return { link: null };
})()`;
function sayScTask(k) {
  const imp = scImport;
  if (!imp || imp.said === k) return;
  imp.said = k;
  islandTask(SC_TASKS[k]);
}
function stopSchoologyImport(keepTask) {
  if (!scImport) return;
  const imp = scImport;
  clearInterval(imp.timer);
  scImport = null;
  scanGlow(imp, false);
  if (!keepTask) islandTask(null);
}
function startSchoologyImport(input, notifyWc) {
  const host = schoologyHost(input);
  if (!host) return { error: 'host' };
  stopSchoologyImport();
  stopPowerSchoolImport();
  const t = createTab({ url: `https://${host}/calendar`, index: nextIndex() });
  ensureView(t);
  scImport = { tabId: t.id, host, until: Date.now() + 20 * 60000, notify: notifyWc, redirected: false, clicks: 0, scans: 0, busy: false, said: '', timer: setInterval(checkSchoology, 1500) };
  sayScTask('wait');
  return { ok: true, host };
}
async function checkSchoology() {
  const imp = scImport;
  if (!imp || imp.busy) return;
  const wc = tabs.get(imp.tabId)?.view?.webContents;
  if (!wc || wc.isDestroyed() || Date.now() > imp.until) { stopSchoologyImport(); return; }
  let url;
  try { url = new URL(wc.getURL()); } catch { return; }
  if (wc.isLoading()) return;
  // Not on Schoology (a school sign-in page), or on its login page: you're logging in.
  if (!/(^|\.)schoology\.com$/i.test(url.hostname) || /^\/(login|register)/i.test(url.pathname)) { sayScTask('login'); return; }
  const hasLogin = await wc.executeJavaScript('!!document.querySelector("input[type=password]")').catch(() => false);
  if (hasLogin) { sayScTask('login'); return; }
  if (!url.pathname.startsWith('/calendar')) {
    if (imp.redirected) { sayScTask('opencal'); return; }
    imp.redirected = true;
    sayScTask('open');
    wc.loadURL(`https://${url.hostname}/calendar`);
    return;
  }
  imp.busy = true;
  if (imp.said !== 'click') { sayScTask('scan'); await scanGlow(imp, true); }
  const started = Date.now();
  let res = null;
  try { res = await wc.executeJavaScript(SC_FIND(imp.clicks < 4 && imp.scans >= 1)); } catch { /* page changed */ }
  if (res?.clicked) imp.clicks++;
  imp.scans++;
  if (res?.link) await new Promise((r) => setTimeout(r, Math.max(0, 1200 - (Date.now() - started))));
  imp.busy = false;
  if (scImport !== imp) return;
  if (res?.link) {
    stopSchoologyImport();
    const link = res.link.replace(/^webcals?:/i, 'https:');
    const existing = settings.calendars.find((f) => f.url === calendar.feedUrl(link));
    let r = existing ? { ok: true } : await calendarAdd(link, 'Schoology', 'tasks');
    if (existing && existing.kind !== 'tasks') calendarEdit(existing.id, { kind: 'tasks' });
    if (r?.error) { toast({ type: 'error', title: 'Couldn\'t read your Schoology calendar', description: r.error }); return; }
    const n = taskList().filter((x) => !x.done && x.source && /schoology/i.test(x.source)).length;
    toast({ type: 'success', title: 'Got your Schoology assignments!', description: n ? `${n} to do. They're in the buddy and on the calendar page.` : 'They\'re in the buddy and on the calendar page.' });
    const notify = imp.notify;
    if (notify && !notify.isDestroyed()) {
      notify.send('schoology-imported', { tasks: n });
      const back = wcToTab.get(notify.id);
      if (back) activate(back.id);
    }
    return;
  }
  // No link yet: after a few looks, ask for the Export click (and keep watching for it).
  if (imp.scans >= 6) { await scanGlow(imp, false); sayScTask('click'); }
}

// ---------------------------------------------------------------- calendar
// Calendar links (.ics: Google Calendar's secret iCal address, Outlook, iCloud, school sites)
// plus the school schedule, in one place: the buddy's home card shows what's next, and
// stratos://calendar has the week. Feeds are fetched every 30 minutes; the links stay on
// this computer (they're secret: anyone with one can read that calendar).
const CAL_FILE = path.join(USER, 'calendar-cache.json');
const CAL_COLORS = ['#378ADD', '#5DCAA5', '#E8913A', '#D96BA0', '#9B7FE8', '#E5C34B', '#E05D5D'];
let calCache = (() => { try { return JSON.parse(fs.readFileSync(CAL_FILE, 'utf8')) || {}; } catch { return {}; } })();
const saveCalCache = () => { try { fs.writeFileSync(CAL_FILE, JSON.stringify(calCache)); } catch { /* disk full */ } };
let calKey = '';
const calAlerted = new Set();
async function fetchFeed(feed) {
  const entry = { at: Date.now(), events: calCache[feed.id]?.events || [], error: null };
  try {
    const r = await net.fetch(feed.url, { signal: AbortSignal.timeout(20000), headers: { accept: 'text/calendar, */*' } });
    if (!r.ok) throw new Error(r.status === 404 || r.status === 403 ? 'That link doesn\'t work anymore.' : `The calendar site said ${r.status}.`);
    const text = await r.text();
    if (text.length > 8e6) throw new Error('That calendar is too big.');
    if (!/BEGIN:VCALENDAR/.test(text)) throw new Error('That link isn\'t a calendar (.ics) link.');
    entry.events = calendar.parseICS(text);
  } catch (err) {
    entry.error = err.name === 'TimeoutError' ? 'The calendar site didn\'t answer.' : (err.message || 'Couldn\'t load it.').slice(0, 120);
  }
  calCache[feed.id] = entry;
  return entry;
}
async function refreshCalendars(only) {
  const feeds = settings.calendars.filter((f) => f.on !== false && (!only || f.id === only));
  await Promise.all(feeds.map(fetchFeed));
  for (const id of Object.keys(calCache)) if (!settings.calendars.some((f) => f.id === id)) delete calCache[id];
  saveCalCache();
  tasksChanged();
}
setInterval(() => refreshCalendars(), 30 * 60000);
// Everything in [from, to): calendar events and (if wanted) school classes, sorted.
function calItems(from, to) {
  const out = [];
  for (const f of settings.calendars) {
    if (f.on === false || f.kind === 'tasks') continue;
    for (const e of calendar.expand(calCache[f.id]?.events || [], from, to)) out.push({ ...e, cal: f.id, calName: f.name, color: f.color });
  }
  if (settings.school && settings.calSchool) {
    let data = null;
    try { data = schoolData(); } catch { /* no schedule */ }
    if (data) {
      for (let d = new Date(from); d.getTime() < to; d = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1)) {
        const day = new Date(d.getFullYear(), d.getMonth(), d.getDate());
        if (!school.isSchoolDay(data, day)) continue;
        for (const p of school.periodsFor(data, day)) {
          if (p.kind !== 'class' && p.kind !== 'lunch' && p.kind !== 'advisory') continue;
          const start = day.getTime() + p.start * 60000;
          const end = day.getTime() + p.end * 60000;
          if (end <= from || start >= to) continue;
          out.push({ title: p.name || 'Class', start, end, allDay: false, location: p.room || '', cal: 'school', calName: 'School', color: p.color || '#8B949E' });
        }
      }
    }
  }
  return out.sort((a, b) => a.start - b.start || a.end - b.end);
}
// The buddy's home card: what's left today (or tomorrow's first things after the last one).
function pushCalendar() {
  const tl = taskList().filter((t) => !t.done);
  const soon = Date.now() + 2 * DAY_MS;
  // Due by the end of tomorrow (or overdue) first, then whatever is next.
  const tasks = { open: tl.length, overdue: tl.filter((t) => t.due && dueEnd(t) < Date.now()).length, items: tl.filter((t) => !t.due || t.due < soon).slice(0, 3).map((t) => ({ id: t.id, title: t.title, due: t.due, allDay: t.allDay, color: t.color })) };
  if (!settings.calendars.some((f) => f.kind !== 'tasks') && !(settings.school && settings.calSchool)) {
    const out0 = { when: 'Today', items: [], tasks };
    const k0 = JSON.stringify(out0);
    if (calKey !== k0) { calKey = k0; island?.webContents.send('calendar', out0); }
    return;
  }
  const now = Date.now();
  const d = new Date();
  const eod = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime();
  let when = 'Today';
  let items = calItems(now, eod).filter((e) => !e.allDay || e.start >= new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime());
  if (!items.length) { when = 'Tomorrow'; items = calItems(eod, eod + 86400000); }
  const out = { when, tasks, items: items.slice(0, 3).map((e) => ({ title: e.title, start: e.start, end: e.end, allDay: e.allDay, color: e.color, now: e.start <= now })) };
  const key = JSON.stringify(out);
  if (key === calKey) return;
  calKey = key;
  if (island && !island.webContents.isDestroyed()) island.webContents.send('calendar', out);
}
// A heads-up from the buddy five minutes before a calendar event (school has its own pill).
function calendarAlerts() {
  if (!settings.calAlerts || !settings.calendars.length) return;
  const now = Date.now();
  for (const e of calItems(now, now + 5 * 60000 + 1000)) {
    if (e.allDay || e.cal === 'school' || e.start <= now) continue;
    const k = `${e.cal}|${e.start}|${e.title}`;
    if (calAlerted.has(k)) continue;
    calAlerted.add(k);
    const mins = Math.max(1, Math.round((e.start - now) / 60000));
    const at = new Date(e.start).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    toast({ type: 'info', title: `${e.title} in ${mins} min`, description: `${at}${e.location ? ` · ${e.location}` : ''}`, duration: 8000 });
  }
  if (calAlerted.size > 500) calAlerted.clear();
}
// ---------------------------------------------------------------- new tab background
const NT_EXT = ['jpg', 'jpeg', 'png', 'webp', 'gif', 'avif'];
const ntBgFile = () => NT_EXT.map((x) => path.join(USER, `newtab-bg.${x}`)).find((f) => fs.existsSync(f)) || null;
async function pickNewtabBg() {
  const r = await dialog.showOpenDialog(win, { title: 'Choose a new tab background', properties: ['openFile'], filters: [{ name: 'Pictures', extensions: NT_EXT }] });
  const src = r.canceled ? null : r.filePaths[0];
  if (!src) return { canceled: true };
  const ext = path.extname(src).slice(1).toLowerCase();
  if (!NT_EXT.includes(ext)) return { error: 'Pick a picture (JPG, PNG, WebP, GIF or AVIF).' };
  try {
    if (fs.statSync(src).size > 25 * 1024 * 1024) return { error: 'That picture is too big (over 25 MB).' };
    for (const x of NT_EXT) fs.rmSync(path.join(USER, `newtab-bg.${x}`), { force: true });
    fs.copyFileSync(src, path.join(USER, `newtab-bg.${ext}`));
  } catch { return { error: 'Couldn\'t copy that picture.' }; }
  settings.ntBg = 'image';
  settings.ntBgAt = Date.now();
  save(); push();
  return { ok: true };
}
function clearNewtabBg() {
  for (const x of NT_EXT) fs.rmSync(path.join(USER, `newtab-bg.${x}`), { force: true });
  settings.ntBg = 'none';
  settings.ntBgAt = 0;
  save(); push();
  return true;
}
const newtabBg = () => ({ kind: settings.ntBg === 'image' && !ntBgFile() ? 'none' : settings.ntBg, url: `stratos://newtab-bg/?v=${settings.ntBgAt}`, dim: settings.ntDim, blur: settings.ntBlur });

// ---------------------------------------------------------------- tasks
// Your own to-dos plus assignments from task feeds (Schoology). Checking one off is
// remembered here; feeds never change.
const TASK_FILE = path.join(USER, 'tasks.json');
let taskData = (() => {
  try { const d = JSON.parse(fs.readFileSync(TASK_FILE, 'utf8')); return { items: Array.isArray(d.items) ? d.items : [], feedDone: d.feedDone && typeof d.feedDone === 'object' ? d.feedDone : {} }; } catch { return { items: [], feedDone: {} }; }
})();
const saveTasks = () => { try { fs.writeFileSync(TASK_FILE, JSON.stringify(taskData)); } catch { /* disk full */ } };
const DAY_MS = 86400000;
function taskList() {
  const now = Date.now();
  const out = [];
  for (const f of settings.calendars) {
    if (f.on === false || f.kind !== 'tasks') continue;
    // Past three weeks (so overdue work shows) through the next four months.
    for (const e of calendar.expand(calCache[f.id]?.events || [], now - 21 * DAY_MS, now + 120 * DAY_MS)) {
      const id = `${f.id}:${(e.uid || e.title).slice(0, 120)}:${e.start}`;
      const doneAt = taskData.feedDone[id] || 0;
      out.push({ id, title: e.title, due: e.start, allDay: e.allDay, done: !!doneAt, doneAt, source: f.name, color: f.color, url: e.url || '' });
    }
  }
  for (const t of taskData.items) out.push({ id: t.id, title: t.title, due: t.due || null, allDay: !!t.allDay, done: !!t.done, doneAt: t.doneAt || 0, source: null, color: '#85B7EB', url: '', mine: true });
  // Old feed tasks that are done, or far overdue, drop away; your own stay until you remove them.
  const keep = out.filter((t) => t.mine || !t.done || now - t.doneAt < 7 * DAY_MS);
  const open = keep.filter((t) => !t.done).sort((a, b) => (a.due ?? Infinity) - (b.due ?? Infinity));
  const done = keep.filter((t) => t.done).sort((a, b) => b.doneAt - a.doneAt).slice(0, 40);
  return [...open, ...done];
}
// The end of a task's due day/moment, for "overdue".
const dueEnd = (t) => (t.allDay ? t.due + DAY_MS : t.due);
function tasksChanged() {
  calKey = ''; pushCalendar();
  for (const t of tabs.values()) {
    if (t.url.startsWith('stratos://calendar') && t.view && !t.view.webContents.isDestroyed()) t.view.webContents.send('tasks-changed');
  }
}
function taskAdd(title, due, allDay) {
  const t = String(title || '').replace(/\s+/g, ' ').trim().slice(0, 200);
  if (!t) return null;
  const d = Number(due);
  taskData.items.push({ id: `t${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`, title: t, due: Number.isFinite(d) && d > 0 ? d : null, allDay: !!allDay, done: false, created: Date.now() });
  if (taskData.items.length > 500) taskData.items = taskData.items.filter((x) => !x.done).slice(-500);
  saveTasks(); tasksChanged();
  return true;
}
function taskToggle(id) {
  id = String(id || '');
  const mine = taskData.items.find((x) => x.id === id);
  if (mine) { mine.done = !mine.done; mine.doneAt = mine.done ? Date.now() : 0; } else if (taskData.feedDone[id]) delete taskData.feedDone[id];
  else if (/^cal[a-z0-9]+:/.test(id)) taskData.feedDone[id] = Date.now();
  // Forget check-offs from feeds that are long past.
  const ids = Object.keys(taskData.feedDone);
  if (ids.length > 2000) for (const k of ids.slice(0, ids.length - 2000)) delete taskData.feedDone[k];
  saveTasks(); tasksChanged();
  const t = taskList().find((x) => x.id === id);
  if (t?.done) cheerBuddy();
  return true;
}
function taskRemove(id) {
  taskData.items = taskData.items.filter((x) => x.id !== String(id));
  saveTasks(); tasksChanged();
  return true;
}
function cheerBuddy() { if (island && !island.webContents.isDestroyed()) island.webContents.send('cheer'); }

// ---------------------------------------------------------------- default browser
// Linux: xdg-settings makes Stratos the browser for links (through stratos.desktop, which
// install-linux.sh writes; an AppImage run without it writes its own). Windows 10/11 don't let
// apps do that themselves: Stratos registers as a browser, then opens Default apps on it.
const { execFile } = require('node:child_process');
const run = (cmd, args) => new Promise((resolve) => execFile(cmd, args, { timeout: 8000, windowsHide: true }, (err, out) => resolve(err ? null : String(out || '').trim())));
const DESKTOP_DIR = path.join(app.getPath('home'), '.local', 'share', 'applications');
async function isDefaultBrowser() {
  if (process.platform === 'linux') {
    const v = await run('xdg-settings', ['get', 'default-web-browser']);
    return v == null ? null : /^stratos\.desktop$/i.test(v);
  }
  if (process.platform === 'win32') {
    const v = await run('reg', ['query', 'HKCU\\Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\https\\UserChoice', '/v', 'ProgId']);
    return v == null ? false : /StratosURL/i.test(v);
  }
  if (process.platform === 'darwin') return app.isDefaultProtocolClient('https');
  return null;
}
async function makeDefaultBrowser() {
  if (!app.isPackaged) return { error: 'Only the installed Stratos can be the default browser.' };
  if (process.platform === 'linux') {
    const file = path.join(DESKTOP_DIR, 'stratos.desktop');
    if (!fs.existsSync(file) && !fs.existsSync('/usr/share/applications/stratos.desktop')) {
      const exe = process.env.APPIMAGE || process.execPath;
      if (/[\s"'`$\\]/.test(exe)) return { error: 'Run build/install-linux.sh first, then try again.' };
      try {
        fs.mkdirSync(DESKTOP_DIR, { recursive: true });
        fs.writeFileSync(file, `[Desktop Entry]\nName=Stratos\nGenericName=Web Browser\nExec=${exe} %U\nIcon=stratos\nTerminal=false\nType=Application\nCategories=Network;WebBrowser;\nMimeType=text/html;application/pdf;x-scheme-handler/http;x-scheme-handler/https;\nStartupWMClass=stratos\n`);
        await run('update-desktop-database', [DESKTOP_DIR]);
      } catch { return { error: 'Couldn\'t register Stratos with your desktop.' }; }
    }
    await run('xdg-settings', ['set', 'default-web-browser', 'stratos.desktop']);
    await run('xdg-mime', ['default', 'stratos.desktop', 'x-scheme-handler/http', 'x-scheme-handler/https', 'text/html']);
    return (await isDefaultBrowser()) ? { ok: true } : { error: 'Your desktop didn\'t accept the change. Pick Stratos in your system settings under Default Applications.' };
  }
  // The Store copy registers itself as a browser through its package; Windows only needs asking.
  if (process.platform === 'win32' && process.windowsStore) {
    await shell.openExternal('ms-settings:defaultapps').catch(() => {});
    return { opened: true };
  }
  if (process.platform === 'win32') {
    const exe = process.execPath;
    const cmd = `"${exe}" "%1"`;
    const base = 'HKCU\\Software\\Clients\\StartMenuInternet\\Stratos';
    const keys = [
      ['HKCU\\Software\\Classes\\StratosURL', '', 'Stratos Link'], ['HKCU\\Software\\Classes\\StratosURL', 'URL Protocol', ''],
      ['HKCU\\Software\\Classes\\StratosURL\\DefaultIcon', '', `"${exe}",0`], ['HKCU\\Software\\Classes\\StratosURL\\shell\\open\\command', '', cmd],
      ['HKCU\\Software\\Classes\\StratosHTML', '', 'Stratos HTML Document'], ['HKCU\\Software\\Classes\\StratosHTML\\DefaultIcon', '', `"${exe}",0`],
      ['HKCU\\Software\\Classes\\StratosHTML\\shell\\open\\command', '', cmd],
      [base, '', 'Stratos'], [`${base}\\DefaultIcon`, '', `"${exe}",0`], [`${base}\\shell\\open\\command`, '', `"${exe}"`],
      [`${base}\\Capabilities`, 'ApplicationName', 'Stratos'], [`${base}\\Capabilities`, 'ApplicationDescription', 'Calm interface. Layered protection.'],
      [`${base}\\Capabilities\\URLAssociations`, 'http', 'StratosURL'], [`${base}\\Capabilities\\URLAssociations`, 'https', 'StratosURL'],
      [`${base}\\Capabilities\\FileAssociations`, '.html', 'StratosHTML'], [`${base}\\Capabilities\\FileAssociations`, '.htm', 'StratosHTML'],
      [`${base}\\Capabilities\\FileAssociations`, '.pdf', 'StratosHTML'], [`${base}\\Capabilities\\StartMenu`, 'StartMenuInternet', 'Stratos'],
      ['HKCU\\Software\\RegisteredApplications', 'Stratos', 'Software\\Clients\\StartMenuInternet\\Stratos\\Capabilities'],
    ];
    for (const [key, name, value] of keys) {
      const args = ['add', key, '/f', '/t', 'REG_SZ', '/d', value];
      if (name) args.splice(2, 0, '/v', name); else args.splice(2, 0, '/ve');
      if ((await run('reg', args)) == null) return { error: 'Couldn\'t register Stratos as a browser.' };
    }
    await shell.openExternal('ms-settings:defaultapps?registeredAppUser=Stratos').catch(() => shell.openExternal('ms-settings:defaultapps'));
    return { opened: true };
  }
  if (process.platform === 'darwin') {
    app.setAsDefaultProtocolClient('http'); app.setAsDefaultProtocolClient('https');
    return { opened: true };
  }
  return { error: 'Not supported here.' };
}

function openCalendar() {
  const existing = order.find((id) => tabs.get(id).url.startsWith('stratos://calendar'));
  if (existing != null) activate(existing);
  else createTab({ url: 'stratos://calendar/', index: nextIndex() });
}
// ---------------------------------------------------------------- Classes (Schoology)
// The Schoology add-on gives your school's own Schoology pages Stratos' look: every class as a
// card (the one you're in now on top), grades and assignments, the calendar. It reads
// Schoology with the login you have there and tells Stratos what it saw (classes, grades,
// what's due), so the cards can follow your schedule. See addons/schoology/wrap.js.
const onSchoology = (url) => { try { const u = new URL(url); return u.protocol === 'https:' && schoology.isSchoologyHost(u.hostname) ? u : null; } catch { return null; } };
function openClasses() {
  const host = addons.installed('schoology') && settings.scWrap !== false && schoology.host();
  // Your school's Schoology home (with Stratos' look), or the page that offers the add-on.
  const existing = order.find((id) => {
    const u = onSchoology(tabs.get(id).url);
    return host ? u && u.hostname === host && /^\/(home)?\/?$/.test(u.pathname) : /^stratos:\/\/(schoology|classes)/.test(tabs.get(id).url);
  });
  if (existing != null) activate(existing);
  else createTab({ url: host ? `https://${host}/home` : 'stratos://schoology/', index: nextIndex() });
}
// On schoology.com, now and then: "there's a nicer way to see this". Up to four times, a few
// days apart, never once the add-on is there or if you turned it off (Settings › Calendar).
function schoologyPromo(t, url) {
  let u;
  try { u = new URL(url); } catch { return; }
  if (t.private || !/(^|\.)schoology\.com$/i.test(u.hostname) || /^\/(api|login|register)/.test(u.pathname)) return;
  if (!settings.scPromo || (addons.installed('schoology') && settings.scWrap !== false)) return;
  if (settings.scPromoN >= 4 || Date.now() - settings.scPromoAt < 3 * DAY_MS) return;
  settings.scPromoAt = Date.now();
  settings.scPromoN = (settings.scPromoN || 0) + 1;
  save();
  // "Try it" gets the add-on and shows this same page with Stratos' look.
  const tryIt = async () => {
    try { if (!addons.installed('schoology')) await addons.install('schoology'); } catch (e) { toast({ type: 'error', title: 'Couldn\'t get it', description: e.message }); return; }
    settings.scWrap = true;
    save();
    const wc = t.view?.webContents;
    if (wc && !wc.isDestroyed() && onSchoology(wc.getURL())) wc.reload(); else openClasses();
  };
  setTimeout(() => toast({ type: 'info', title: 'Schoology, but nicer', description: 'Stratos can give Schoology a clean look: every class as a card, the one you\'re in on top, with your grades and calendar beside them.', duration: 12000, button: { title: 'Try it', onClick: tryIt } }), 2500);
}
// Class names differ between PowerSchool and Schoology ("AP Comp Sci A" vs "AP Computer
// Science A: Section 2"): compare words, letting a short word match the start of a long one.
const NAME_STOP = new Set(['the', 'of', 'and', 'section', 'sec', 'class', 'course', 'period', 'per', 'block', 'full', 'year', 'semester', 'sem', 's1', 's2', 'q1', 'q2', 'q3', 'q4']);
const words = (s) => String(s || '').toLowerCase().replace(/\./g, '').replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').split(' ').filter((w) => w && !NAME_STOP.has(w) && !/^\d+$/.test(w));
function nameScore(a, b) {
  const A = words(a); const B = words(b);
  if (!A.length || !B.length) return 0;
  const same = (x, y) => x === y || (Math.min(x.length, y.length) >= 3 && (x.startsWith(y) || y.startsWith(x)));
  const hit = A.filter((x) => B.some((y) => same(x, y))).length;
  return hit / Math.min(A.length, B.length) - Math.abs(A.length - B.length) * 0.02;
}
function pushClasses() {
  for (const id of order) {
    const t = tabs.get(id);
    if (t?.view && !t.view.webContents.isDestroyed() && onSchoology(t.view.webContents.getURL())) t.view.webContents.send('classes-changed');
  }
}
function classesState() {
  const { at, data } = schoology.cached();
  const st = schoolState();
  let sdata = null;
  try { sdata = settings.school ? schoolData() : null; } catch { /* no schedule */ }
  const classes = (sdata?.classes || []).filter((c) => c.name && c.key !== 'free').map((c) => ({ key: c.key, name: c.name, teacher: c.teacher || '', room: c.room || '', color: c.colorHex || null }));
  const links = schoology.links();
  const hiddenIds = new Set(schoology.hidden());
  const todayIdx = new Map();
  (st?.periods || []).forEach((p, i) => { if (p.classKey && !todayIdx.has(p.classKey)) todayIdx.set(p.classKey, { i, start: p.start, end: p.end }); });
  const curKey = st?.state === 'in' ? st.current?.classKey : null;
  const nextKey = ['in', 'between', 'before'].includes(st?.state) ? st.next?.classKey : null;
  const now = Date.now();
  const doneIds = new Set(taskList().filter((t) => t.done && t.url).map((t) => (/\/assignment\/(\d+)/.exec(t.url) || [])[1]).filter(Boolean));
  const cards = (data?.sections || []).map((s) => {
    let cls = null;
    if (links[s.id]) cls = classes.find((c) => c.key === links[s.id]) || null;
    if (!cls && !(s.id in links)) {
      let best = 0;
      for (const c of classes) { const sc = Math.max(nameScore(s.title, c.name), nameScore(`${s.title} ${s.section}`, c.name)); if (sc > best && sc >= 0.6) { best = sc; cls = c; } }
    }
    const today = cls ? todayIdx.get(cls.key) || null : null;
    const due = s.due.filter((a) => !doneIds.has(a.id) && a.due > now - 86400000).slice(0, 4);
    return { ...s, due, dueWeek: s.due.filter((a) => !doneIds.has(a.id) && a.due > now && a.due < now + 7 * 86400000).length, cls, today, now: !!cls && cls.key === curKey, next: !!cls && cls.key === nextKey, linked: s.id in links, hidden: hiddenIds.has(s.id) };
  });
  const rank = (c) => (c.hidden ? 5000 : c.now ? -2 : c.next ? -1 : c.today ? c.today.i : 1000);
  cards.sort((a, b) => rank(a) - rank(b) || a.title.localeCompare(b.title));
  return {
    connected: schoology.connected(), host: schoology.host(), at, on: addons.installed('schoology') && settings.scWrap !== false,
    school: st ? { state: st.state, dayLabel: st.dayLabel, seconds: st.seconds, progress: st.progress, current: st.current, next: st.next, nextLabel: st.nextLabel, nextFirst: st.nextFirst } : null,
    cards, classes,
  };
}
// Settings › Calendar: the list, with the links shortened (they're secret).
function calendarList() {
  return settings.calendars.map((f) => {
    const c = calCache[f.id];
    let host = '';
    try { host = new URL(f.url).hostname; } catch { /* bad */ }
    return { id: f.id, name: f.name, color: f.color, on: f.on !== false, kind: f.kind === 'tasks' ? 'tasks' : 'events', host, at: c?.at || 0, error: c?.error || null, events: c?.events?.length || 0 };
  });
}
async function calendarAdd(input, name, kind) {
  const url = calendar.feedUrl(input);
  if (!url) return { error: 'Paste a calendar link that starts with https:// or webcal://.' };
  if (settings.calendars.length >= 20) return { error: 'That\'s a lot of calendars! Remove one first.' };
  if (settings.calendars.some((f) => f.url === url)) return { error: 'That calendar is already added.' };
  let host = '';
  try { host = new URL(url).hostname; } catch { /* checked */ }
  const guess = /google\.com$/.test(host) ? 'Google Calendar' : /icloud\.com$/.test(host) ? 'iCloud' : /outlook|office365|live\.com/.test(host) ? 'Outlook' : host.replace(/^www\./, '');
  // Schoology's calendar link is your assignments: those become tasks, not events.
  const isTasks = kind === 'tasks' || (kind !== 'events' && /schoology/i.test(host));
  const feed = { id: `cal${Date.now().toString(36)}`, name: String(name || '').trim().slice(0, 40) || (/schoology/i.test(host) ? 'Schoology' : guess), url, color: CAL_COLORS[settings.calendars.length % CAL_COLORS.length], on: true, kind: isTasks ? 'tasks' : 'events' };
  const entry = await fetchFeed(feed);
  if (entry.error && !entry.events.length) { delete calCache[feed.id]; return { error: entry.error }; }
  settings.calendars = [...settings.calendars, feed];
  save(); saveCalCache();
  tasksChanged();
  return { ok: true, list: calendarList(), kind: feed.kind };
}
function calendarEdit(id, a) {
  const f = settings.calendars.find((x) => x.id === id);
  if (!f || !a) return calendarList();
  if (a.remove) { settings.calendars = settings.calendars.filter((x) => x.id !== id); delete calCache[id]; saveCalCache(); }
  if (typeof a.name === 'string' && a.name.trim()) f.name = a.name.trim().slice(0, 40);
  if (isColor(a.color)) f.color = a.color;
  if (typeof a.on === 'boolean') f.on = a.on;
  if (a.kind === 'tasks' || a.kind === 'events') f.kind = a.kind;
  save();
  tasksChanged();
  return calendarList();
}

// ---------------------------------------------------------------- focus mode
// While a focus session runs (the buddy's focus timer, or every class period when "Focus
// during class" is on), distracting sites are paused: opening one shows a calm "focus time"
// page instead. With breaks allowed, the page offers five minutes on that site.
let focusUntil = 0;              // end of a focus timer session (ms)
let focusLen = 0;                // its length (ms)
const focusBreak = new Map();    // host -> break ends (ms)
let focusWas = false;
function focusInfo() {
  const now = Date.now();
  if (focusUntil > now) return { why: 'timer', until: focusUntil, span: focusLen || focusUntil - now };
  if (settings.focusClass) {
    const st = schoolState();
    if (st?.state === 'in' && st.current?.kind === 'class') return { why: 'class', until: now + st.seconds * 1000, span: (st.current.end - st.current.start) * 60000, name: st.current.name, color: st.current.color };
  }
  return null;
}
function focusBlocked(url) {
  let host;
  try { const x = new URL(url); if (!/^https?:$/.test(x.protocol)) return false; host = x.hostname.toLowerCase(); } catch { return false; }
  if (!(settings.focusSites || []).some((h) => host === h || host.endsWith(`.${h}`))) return false;
  if ((focusBreak.get(host) || 0) > Date.now()) return false;
  return !!focusInfo();
}
const focusPage = (url) => `stratos://focus/?u=${encodeURIComponent(url)}`;
// When focus starts, tabs already on a paused site move to the focus page.
function focusCheck() {
  const on = !!focusInfo();
  if (on && !focusWas) {
    for (const t of tabs.values()) {
      const wc = t.view?.webContents;
      if (wc && !wc.isDestroyed() && focusBlocked(wc.getURL())) wc.loadURL(focusPage(wc.getURL()));
    }
  }
  focusWas = on;
}
function startFocus(minutes) {
  const m = Math.max(0, Math.min(180, Number(minutes) || 0));
  focusUntil = m ? Date.now() + m * 60000 : 0;
  focusLen = m * 60000;
  if (island && !island.webContents.isDestroyed()) island.webContents.send('focus', focusUntil, m * 60000);
  else if (m) ensureIsland().then(() => island?.webContents.send('focus', focusUntil, m * 60000));
  focusCheck();
}
setInterval(focusCheck, 5000);

// ---------------------------------------------------------------- class workspaces
// With "Class spaces" on, each class gets a workspace (its tabs are kept there), and Stratos
// switches to it when the class starts. When school is over it goes back to where you were.
let lastClassKey = null;
let homeWs = null;
function classSpaceFor(key, name, color) {
  let ws = workspaces.find((w) => w.classKey === key);
  if (!ws) {
    ws = { id: `w${Date.now()}`, name: name.slice(0, 40), icon: 'school', color: isColor(color) ? color : WS_COLORS[workspaces.length % WS_COLORS.length], classKey: key };
    workspaces.push(ws);
  } else if (ws.name !== name && !ws.renamed) ws.name = name.slice(0, 40);
  return ws;
}
function schoolTick() {
  if (!settings.school || !settings.classSpaces || !win) { lastClassKey = null; return; }
  const st = schoolState();
  const cur = st?.state === 'in' && st.current?.classKey && st.current.kind === 'class' ? st.current : null;
  const key = cur ? cur.classKey : null;
  if (key === lastClassKey) return;
  const prev = lastClassKey;
  lastClassKey = key;
  if (cur) {
    const name = cur.name.replace(/\s*\((1|2)\/2\)$/, '');
    const ws = classSpaceFor(key, name, cur.color);
    if (activeWs === ws.id) { push(); save(); return; }
    const from = activeWs;
    if (!workspaces.find((w) => w.id === from)?.classKey) homeWs = from;
    switchWorkspace(ws.id);
    push(); save();
    toast({ type: 'info', title: `${name} started`, description: 'Switched to its tabs.', button: { title: 'Go back', onClick: () => { if (workspaces.find((w) => w.id === from)) switchWorkspace(from); } } });
  } else if (prev && st && ['after', 'off'].includes(st.state) && homeWs && workspaces.find((w) => w.id === homeWs)) {
    // School's out: back to the space you had before the first class.
    if (workspaces.find((w) => w.id === activeWs)?.classKey) switchWorkspace(homeWs);
    homeWs = null;
  }
}

// ---------------------------------------------------------------- PowerSchool import
// Setup (or Settings › School) opens your school's PowerSchool in a tab. After you sign in,
// Stratos looks for the class list on the pages you open (it goes to My Schedule itself
// once) and reads the table: blocks, course names, teachers, rooms and dates. Nothing leaves
// this computer.
const PS_EXTRACT = `(() => {
  const RE = /([0-9]+[xy](?:-[0-9]+[xy])?|ADV)\\([A-Z,\\-]+\\)/;
  const docs = [document];
  for (const f of document.querySelectorAll('iframe')) { try { if (f.contentDocument) docs.push(f.contentDocument); } catch {} }
  let best = null, score = 0;
  for (const d of docs) for (const t of d.querySelectorAll('table')) {
    const rows = [...t.rows].map((r) => [...r.cells].map((c) => c.innerText));
    const n = rows.filter((r) => r.some((c) => RE.test(c))).length;
    if (n > score) { score = n; best = rows; }
  }
  return { rows: best || [], path: location.pathname };
})()`;
let psImport = null; // { tabId, host, path, until, notify, redirected, busy, said, glow, timer }
function powerSchoolHost(input) {
  if (school.PRESETS[input]) return school.PRESETS[input].powerschool;
  let h = String(input || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/[/?#].*$/, '');
  if (h && !/^[a-z0-9.-]+$/.test(h)) return null;
  if (h && !h.includes('.')) h = `${h}.powerschool.com`;
  if (h) return h;
  // From history: a PowerSchool site you've been to.
  for (const x of history) {
    try { const u = new URL(x.url); if (/powerschool\.com$/i.test(u.hostname) || u.pathname.startsWith('/guardian/')) return u.hostname; } catch { /* skip */ }
  }
  return null;
}
// The buddy says what's happening: waiting, "log in", opening your schedule, scanning.
function islandTask(task) {
  if (!island && !task) return;
  ensureIsland().then(() => island?.webContents.send('task', task));
}
// A soft teal-blue glow around the page while Stratos reads it (like the localhost ring).
const SCAN_CSS = `
html::before {
  content: "" !important; position: fixed !important; inset: 0 !important; z-index: 2147483647 !important;
  pointer-events: none !important; will-change: opacity;
  box-shadow:
    inset 0 0 0 2px rgba(93, 202, 165, .9),
    inset 0 0 16px 4px rgba(133, 183, 235, .65),
    inset 0 0 46px 10px rgba(55, 138, 221, .38),
    inset 0 0 96px 18px rgba(93, 202, 165, .2) !important;
  animation: stratos-scan 1.6s ease-in-out infinite !important;
}
@keyframes stratos-scan { 0%, 100% { opacity: 1; } 50% { opacity: .55; } }`;
async function scanGlow(imp, on) {
  const wc = tabs.get(imp.tabId)?.view?.webContents;
  if (!wc || wc.isDestroyed()) return;
  if (on && !imp.glow) imp.glow = await wc.insertCSS(SCAN_CSS).catch(() => null);
  else if (!on && imp.glow) { wc.removeInsertedCSS(imp.glow).catch(() => {}); imp.glow = null; }
}
function stopPowerSchoolImport(keepTask) {
  if (!psImport) return;
  const imp = psImport;
  clearInterval(imp.timer);
  psImport = null;
  scanGlow(imp, false);
  if (!keepTask) islandTask(null);
}
function startPowerSchoolImport(input, notifyWc) {
  const host = powerSchoolHost(input);
  if (!host) return { error: 'host' };
  stopPowerSchoolImport();
  stopSchoologyImport();
  // Straight to the class list; PowerSchool asks you to sign in first and Stratos follows along.
  const preset = Object.values(school.PRESETS).find((p) => p.powerschool === host);
  const path0 = preset?.schedule || '/guardian/myschedule.html';
  const t = createTab({ url: `https://${host}${path0}`, index: nextIndex() });
  ensureView(t);
  psImport = { tabId: t.id, host, path: path0, until: Date.now() + 20 * 60000, notify: notifyWc, redirected: false, busy: false, said: '', timer: setInterval(checkPowerSchool, 1500) };
  sayTask('wait');
  return { ok: true, host };
}
const TASKS = {
  wait: { icon: 'wait', text: 'Waiting for your schedule to open…' },
  login: { icon: 'key', text: 'Log in to PowerSchool' },
  open: { icon: 'wait', text: 'Opening your schedule…' },
  scan: { icon: 'scan', text: 'Scanning your classes…' },
  lost: { icon: 'key', text: 'Open My Schedule (list view)' },
};
function sayTask(k) {
  const imp = psImport;
  if (!imp || imp.said === k) return;
  imp.said = k;
  islandTask(TASKS[k]);
}
async function checkPowerSchool() {
  const imp = psImport;
  if (!imp || imp.busy) return;
  const t = tabs.get(imp.tabId);
  const wc = t?.view?.webContents;
  if (!wc || wc.isDestroyed() || Date.now() > imp.until) { stopPowerSchoolImport(); return; }
  let url;
  try { url = new URL(wc.getURL()); } catch { return; }
  if (url.hostname !== imp.host) return;
  if (wc.isLoading()) { if (imp.said !== 'scan') sayTask(imp.said === 'open' ? 'open' : imp.said === 'login' ? 'login' : 'wait'); return; }
  // Not signed in yet: PowerSchool shows its sign-in page under /public/.
  if (!url.pathname.startsWith('/guardian/')) { sayTask('login'); return; }
  // Signed in but somewhere else: go to the class list (once).
  if (url.pathname !== imp.path && !imp.redirected) {
    imp.redirected = true;
    sayTask('open');
    wc.loadURL(`https://${imp.host}${imp.path}`);
    return;
  }
  imp.busy = true;
  sayTask('scan');
  await scanGlow(imp, true);
  let res = null;
  const started = Date.now();
  try { res = await wc.executeJavaScript(PS_EXTRACT); } catch { /* page changed */ }
  // Let the glow be seen for a moment, so it's clear what happened.
  await new Promise((r) => setTimeout(r, Math.max(0, 1400 - (Date.now() - started))));
  imp.busy = false;
  if (psImport !== imp) return;
  const courses = school.parsePowerSchool(res?.rows || []);
  if (courses.length >= 2) {
    stopPowerSchoolImport();
    const data = school.fromCourses(courses, schoolData(), res?.rows);
    writeSchool(data);
    settings.school = true;
    save(); push(); pushSchool();
    const n = data.classes.filter((c) => c.imported).length;
    toast({ type: 'success', title: `Got your ${n} classes!`, description: 'Your schedule is set. See it on the new tab page.' });
    const notify = imp.notify;
    if (notify && !notify.isDestroyed()) {
      notify.send('school-imported', { classes: n });
      const back = wcToTab.get(notify.id);
      if (back) activate(back.id);
    }
    return;
  }
  // No class list on this page: say where to find it and keep watching.
  await scanGlow(imp, false);
  sayTask('lost');
}

// ---------------------------------------------------------------- bookmarks (imported)
const BOOKMARKS_FILE = path.join(USER, 'bookmarks.json');
let bookmarks = [];
try { bookmarks = JSON.parse(fs.readFileSync(BOOKMARKS_FILE, 'utf8')); } catch { /* none yet */ }
function saveBookmarks() { try { fs.writeFileSync(BOOKMARKS_FILE, JSON.stringify(bookmarks)); } catch { /* ignore */ } }

// ---------------------------------------------------------------- changelog
// The entry for this version from CHANGELOG.md (shipped with the app): [text, ...].
function whatsNew(version = app.getVersion()) {
  try {
    const md = fs.readFileSync(path.join(app.getAppPath(), 'CHANGELOG.md'), 'utf8');
    const start = md.indexOf(`\n## ${version}`);
    if (start < 0) return [];
    const end = md.indexOf('\n## ', start + 4);
    const items = [];
    for (const line of md.slice(start, end < 0 ? undefined : end).split('\n').slice(2)) {
      if (line.startsWith('- ')) items.push(line.slice(2).trim());
      else if (/^\s+\S/.test(line) && items.length) items[items.length - 1] += ` ${line.trim()}`;
    }
    return items.map((x) => x.replace(/`/g, ''));
  } catch { return []; }
}

// ---------------------------------------------------------------- import from other browsers
// Each part is imported on its own, so a locked history file doesn't stop the bookmarks.
async function importFrom(id, what) {
  const p = importer.detect().find((x) => x.id === id);
  if (!p) throw new Error('That browser profile wasn\'t found. Reopen Settings and try again.');
  const res = { history: 0, bookmarks: 0, essentials: 0, passwords: 0, passwordsUpdated: 0, errors: [] };
  const why = (part, e) => {
    dlog(`[import] ${p.browser} ${part} failed`, e?.cause || e);
    const locked = e?.message === 'locked' || /EBUSY|EPERM|EACCES|locked|busy/i.test(String(e?.cause?.message || e?.message));
    res.errors.push(locked ? `${part}: ${p.browser} is using it. Close ${p.browser} completely and try again.` : `${part}: ${e?.message || e}`);
  };
  dlog('[import] start', { browser: p.browser, kind: p.kind, what });
  if (what.history) {
    try {
      const have = new Map(history.map((h) => [h.url, h]));
      for (const h of importer.history(p)) {
        if (!Number.isFinite(h.time)) continue;
        const cur = have.get(h.url);
        if (cur) { if (h.time > cur.time) cur.time = h.time; continue; }
        const e = { url: h.url, title: h.title, favicon: null, time: h.time };
        history.push(e); have.set(h.url, e); res.history++;
      }
      history.sort((a, b) => b.time - a.time);
      if (history.length > 5000) history.length = 5000;
      saveHistory();
    } catch (e) { why('History', e); }
  }
  if (what.bookmarks) {
    try {
      const have = new Set(bookmarks.map((b) => b.url));
      const bm = importer.bookmarks(p);
      for (const b of bm) {
        if (have.has(b.url)) continue;
        have.add(b.url);
        bookmarks.push({ url: b.url, title: b.title, folder: b.folder || '', from: p.browser });
        res.bookmarks++;
      }
      saveBookmarks();
      // The old bookmarks bar becomes Essentials (pinned, loaded when clicked).
      const pinned = new Set([...tabs.values()].filter((t) => t.pinned).map((t) => t.url));
      for (const b of bm.filter((x) => x.bar).slice(0, 24)) {
        if (pinned.has(b.url)) continue;
        pinned.add(b.url);
        createTab({ url: b.url, title: b.title, pinned: true, activate: false, lazy: true });
        res.essentials++;
      }
      push(); save();
    } catch (e) { why('Bookmarks', e); }
  }
  if (what.passwords) {
    // Straight from the other browser's files into the keyring-locked vault: never logged.
    try {
      const why = passwords.unavailableReason();
      if (why) throw new Error(why);
      const r = passwords.importEntries(await importer.passwords(p));
      res.passwords = r.added;
      res.passwordsUpdated = r.updated;
    } catch (e) { res.errors.push(`Passwords: ${e?.message || e}`); dlog(`[import] ${p.browser} passwords failed`); }
  }
  dlog('[import] done', { history: res.history, bookmarks: res.bookmarks, essentials: res.essentials, passwords: res.passwords, errors: res.errors.length });
  return res;
}

// ---------------------------------------------------------------- passwords
passwords.init(path.join(USER, 'passwords.vault'));
schoology.init(USER);
addons.init(USER);
// Offers waiting for a click in the island: where they came from, checked again on use.
let keyringWarned = false;
function pwAvailable() {
  const why = passwords.unavailableReason();
  if (why && !keyringWarned) { keyringWarned = true; toast({ type: 'warning', title: 'Passwords can\'t be saved', description: why, duration: 6000 }); }
  return !why;
}
function fillFrame(frame, origin, cred) {
  if (!frame || frame.isDestroyed?.() || frame.origin !== origin) return;
  passwords.touch(cred.id);
  frame.send('pw:fill', { username: cred.username, password: cred.password });
}
const fromPrivate = (frame) => { try { return !!tabOf(webContents.fromFrame(frame))?.private; } catch { return false; } };
function offerFill(frame) {
  if (fromPrivate(frame)) return;
  const origin = passwords.originOf(frame.origin);
  if (!origin || !settings.passwordsOffer || passwords.unavailableReason()) return;
  let creds;
  try { creds = passwords.forOrigin(origin); } catch (e) { dlog('[passwords] unlock failed'); return; }
  if (!creds.length) return;
  const host = new URL(origin).host;
  if (creds.length === 1) {
    const c = creds[0];
    toast({ type: 'info', title: `Sign in as ${c.username || 'saved login'}?`, description: `Saved password for ${host}`, duration: 8000, lock: true, button: { title: 'Fill', onClick: () => fillFrame(frame, origin, passwords.get(c.id)) } });
  } else {
    toast({
      type: 'info', title: `${creds.length} saved logins for ${host}`, description: 'Choose one to fill', duration: 8000, lock: true,
      button: { title: 'Choose', onClick: () => Menu.buildFromTemplate(creds.map((c) => ({ label: c.username || '(no username)', click: () => fillFrame(frame, origin, passwords.get(c.id)) }))).popup({ window: win }) },
    });
  }
}
function offerSave(frame, username, password) {
  if (fromPrivate(frame)) return;
  const origin = passwords.originOf(frame.origin);
  if (!origin || !password || !settings.passwordsOffer || !pwAvailable()) return;
  let kind;
  try { kind = passwords.compare(origin, username, password); } catch (e) { dlog('[passwords] unlock failed'); return; }
  if (kind === 'same') return;
  const host = new URL(origin).host;
  toast({
    type: 'info', lock: true, duration: 12000,
    title: kind === 'update' ? 'Update saved password?' : 'Save password?',
    description: `${username || 'No username'} · ${host}`,
    button: {
      title: kind === 'update' ? 'Update' : 'Save',
      onClick: () => {
        try { passwords.upsert(origin, username, password); toast({ type: 'success', title: kind === 'update' ? 'Password updated' : 'Password saved', description: host, lock: true }); }
        catch (e) { toast({ type: 'error', title: 'Couldn\'t save the password', description: e.message }); }
      },
    },
  });
}
// Copy a password, then clear it from the clipboard after 30 s (if it's still there).
function copySecret(secret, title) {
  clipboard.writeText(secret);
  toast({ type: 'success', title, description: 'Clears from the clipboard in 30 seconds', lock: true });
  setTimeout(() => { if (clipboard.readText() === secret) clipboard.writeText(''); }, 30000);
}

// ---------------------------------------------------------------- island (top center)
// One small transparent view at the top center of the page: sileo toasts, a media pill
// that expands on hover, and "copied" notes. The renderer reports the size it needs and
// the view is kept exactly that big, so it never blocks clicks on the page around it.
let island = null;
let islandReady = null;
let islandSize = { w: 0, h: 0 };
const toastActions = new Map();
function ensureIsland() {
  if (!island) {
    island = new WebContentsView({
      webPreferences: { preload: preload('island'), sandbox: true, contextIsolation: true },
    });
    island.setBackgroundColor('#00000000');
    island.setVisible(false);
    islandReady = new Promise((r) => island.webContents.once('did-finish-load', r));
    island.webContents.on('did-finish-load', () => { pushIslandConfig(); schoolKey = ''; pushSchool(); calKey = ''; pushCalendar(); });
    // Shortcuts still work while the find box in the buddy has the keyboard.
    island.webContents.on('before-input-event', (e, input) => {
      if (input.type === 'keyDown' && (input.control || input.meta) && input.key.toLowerCase() === 'f') return; // the box selects its text
      if (handleKey(input)) e.preventDefault();
    });
    island.webContents.loadFile(page('island/island.html'));
  }
  return islandReady;
}
// What the island needs to know about settings: the buddy, and when the next stretch break is.
let breakAt = 0;        // when the next "time to stretch" note is due (focused time only)
let lastFocusTick = Date.now();
function pushIslandConfig() {
  if (!island) return;
  island.webContents.send('config', {
    buddy: settings.islandBuddy, breakAt: settings.breakEvery ? breakAt : 0,
    shape: settings.buddyShape, eyes: settings.buddyEyes, color: settings.buddyColor, glow: settings.buddyGlow,
  });
}
// Count only the minutes Stratos is in front; a break note when they add up.
const BREAK_LINES = [
  ['Stretch break! 🙆', 'Stand up, reach for the sky and wiggle your fingers.'],
  ['Eyes need a rest 👀', 'Look at something far away for 20 seconds.'],
  ['Water time 💧', 'Grab a sip of water and come right back.'],
  ['Shake it out! 🕺', 'Roll your shoulders and take three deep breaths.'],
];
setInterval(() => {
  const now = Date.now();
  const gap = now - lastFocusTick;
  lastFocusTick = now;
  if (!settings.breakEvery || !win || win.isDestroyed()) { breakAt = 0; return; }
  if (!win.isFocused()) { if (breakAt) breakAt += gap; return; } // paused while away
  if (!breakAt || gap > 5 * 60000) { breakAt = now + settings.breakEvery * 60000; pushIslandConfig(); return; }
  if (now >= breakAt) {
    const [title, description] = BREAK_LINES[Math.floor(Math.random() * BREAK_LINES.length)];
    toast({ type: 'info', title, description, duration: 10000 });
    breakAt = now + settings.breakEvery * 60000;
    pushIslandConfig();
  }
}, 30000);
// The page's pointer, for the buddy's eyes: in island coordinates, a few times a second at most.
let lastPointer = 0;
function relayPointer(view, x, y) {
  if (!island?.getVisible() || !view || !settings.islandBuddy) return;
  const now = Date.now();
  if (now - lastPointer < 30) return;
  lastPointer = now;
  const vb = view.getBounds();
  const ib = island.getBounds();
  const z = view.webContents.getZoomFactor?.() || 1;
  island.webContents.send('pointer', vb.x + x * z - ib.x, vb.y + y * z - ib.y);
}
// The island sits under the middle of the screen (where the laptop's camera is), not the
// middle of the page: the screen's center, in the window's coordinates. Wayland doesn't tell
// apps where their window is, so on Hyprland it's asked over its IPC socket; elsewhere
// Electron knows the window's position.
let screenCenterX = null;
const HYPR = process.env.HYPRLAND_INSTANCE_SIGNATURE && process.env.XDG_RUNTIME_DIR
  ? path.join(process.env.XDG_RUNTIME_DIR, 'hypr', process.env.HYPRLAND_INSTANCE_SIGNATURE) : null;
function hyprQuery(cmd) {
  return new Promise((resolve) => {
    const sock = require('net').connect(path.join(HYPR, '.socket.sock'));
    let out = '';
    const done = (v) => { sock.destroy(); resolve(v); };
    sock.setTimeout(800, () => done(null));
    sock.on('connect', () => sock.write(cmd));
    sock.on('data', (d) => { out += d; });
    sock.on('end', () => { try { done(JSON.parse(out)); } catch { done(null); } });
    sock.on('error', () => done(null));
  });
}
async function updateScreenCenter() {
  if (!win || win.isDestroyed()) return;
  let x = null;
  if (HYPR) {
    const [clients, monitors] = await Promise.all([hyprQuery('j/clients'), hyprQuery('j/monitors')]);
    const c = Array.isArray(clients) && clients.find((k) => k.pid === process.pid);
    const m = c && Array.isArray(monitors) && monitors.find((k) => k.id === c.monitor);
    // Only a window that fills the screen centers the buddy on the screen; a smaller one
    // keeps it in the middle of the window.
    const mw = m && m.width / (m.scale || 1);
    if (c && m && (c.fullscreen || win.isMaximized() || c.size[0] >= mw * 0.9)) x = m.x + mw / 2 - c.at[0];
  } else {
    const cb = win.getContentBounds();
    const d = screen.getDisplayMatching(cb);
    if (win.isMaximized() || win.isFullScreen() || cb.width >= d.workArea.width * 0.9) x = d.bounds.x + d.bounds.width / 2 - cb.x;
  }
  const v = Number.isFinite(x) ? Math.round(x) : null;
  if (v !== screenCenterX) { screenCenterX = v; placeIsland(); }
}
let centerTimer = null;
const queueScreenCenter = () => { clearTimeout(centerTimer); centerTimer = setTimeout(updateScreenCenter, 120); };
function watchWindowPosition() {
  win.on('move', queueScreenCenter);
  win.on('resize', queueScreenCenter);
  win.on('focus', queueScreenCenter);
  if (!HYPR) return;
  // Hyprland events (window moved, workspace or monitor changed…), from its event socket.
  const connect = () => {
    const ev = require('net').connect(path.join(HYPR, '.socket2.sock'));
    ev.on('data', (d) => { if (/^(movewindow|activewindow|changefloatingmode|fullscreen|workspace|moveworkspace|monitor|resizewindow)/m.test(String(d))) queueScreenCenter(); });
    ev.on('error', () => {});
    ev.on('close', () => { if (win && !win.isDestroyed()) setTimeout(connect, 3000); });
  };
  connect();
  queueScreenCenter();
}
function placeIsland() {
  if (!island || !win) return;
  const show = islandSize.w > 0 && !htmlFullscreen;
  if (show) {
    const [cw, ch] = win.getContentSize(); // content coordinates (getContentBounds is screen position on Windows)
    const r = contentRect || { x: 0, y: 0, width: cw, height: ch };
    const w = Math.min(islandSize.w, r.width);
    const center = screenCenterX ?? r.x + r.width / 2;
    const x = Math.min(Math.max(r.x, center - w / 2), r.x + r.width - w);
    island.setBounds({ x: Math.round(x), y: r.y, width: w, height: islandSize.h });
  }
  if (show && !island.getVisible()) win.contentView.addChildView(island);
  island.setVisible(show);
}
function raiseIsland() { if (island?.getVisible()) win.contentView.addChildView(island); }
const TOAST_SIZE = { w: 380, h: 200 };
async function toast(t) {
  if (!win || win.isDestroyed()) return;
  await ensureIsland();
  // Make room first: sileo measures and animates the toast as it mounts, which needs a
  // visible view of full size (the renderer keeps this size until the toasts are gone).
  if (!islandSize.w) {
    islandSize = { ...TOAST_SIZE };
    placeIsland();
    await new Promise((r) => setTimeout(r, 50));
  }
  if (t.button?.onClick) {
    const id = `${Date.now()}${Math.random()}`;
    toastActions.set(id, t.button.onClick);
    setTimeout(() => toastActions.delete(id), 60000);
    t = { ...t, button: { title: t.button.title, id } };
  }
  island.webContents.send('toast', t);
}
// "Copied" note. clip: { text } or { img: data URL }.
let lastClip = 0;
function copied(clip, extra = {}) {
  const now = Date.now();
  if (now - lastClip < 250 && !clip.img) return;
  lastClip = now;
  toast({ type: 'success', title: 'Copied', ...extra, clip });
}

// Media pill: the playing tab, or one paused in the last 30s (so it can be resumed).
let islandMediaKey = 'null';
async function islandMedia() {
  if (!win || win.isDestroyed()) return;
  if (![...tabs.values()].some((t) => t.view && (t.hadMedia || t.audible))) {
    if (islandMediaKey === 'null') return;
  }
  const list = await mediaInfo();
  const now = Date.now();
  for (const m of list) if (!m.paused) tabs.get(m.id).lastPlaying = now;
  const recent = (m) => now - (tabs.get(m.id)?.lastPlaying || 0) < 30000;
  const m = !settings.islandMedia ? null : list.find((x) => !x.paused) || list.filter(recent).sort((a, b) => tabs.get(b.id).lastPlaying - tabs.get(a.id).lastPlaying)[0] || null;
  const out = m && { id: m.id, title: m.title || m.tabTitle, artist: m.artist || m.host, art: m.art, favicon: m.favicon, paused: m.paused, time: m.time, duration: m.duration };
  const key = JSON.stringify(out);
  if (key === islandMediaKey) return;
  islandMediaKey = key;
  await ensureIsland();
  island.webContents.send('media', out);
}
setInterval(islandMedia, 1000);

// ---------------------------------------------------------------- developer mode (Ctrl+D)
// Phone / tablet emulation (the same Chrome DevTools Protocol calls DevTools' device
// mode uses) and a console docked under the page.
const DEVICES = {
  phone: {
    w: 390, h: 844, dpr: 3, label: 'iPhone 15',
    ua: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
  },
  tablet: {
    w: 820, h: 1180, dpr: 2, label: 'iPad Air',
    ua: 'Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
  },
};
// Developer mode (Ctrl+D): device sizes, rotate, console, screenshot and hard reload, shown
// by the buddy in the island instead of a panel of its own.
let devOn = false;
function pillState() {
  const t = tabs.get(activeId);
  if (!island || !t) return;
  const d = t.device ? DEVICES[t.device] : null;
  island.webContents.send('dev', devOn ? {
    device: t.device || 'desktop', rotated: !!t.rotated, console: !!t.devtoolsView,
    size: d ? (t.rotated ? `${d.h}×${d.w}` : `${d.w}×${d.h}`) : '',
  } : null);
}
// Screenshots go to the clipboard; the toast offers to save a copy to Downloads.
// Screenshots go to the clipboard (Electron 45's async, web-style ClipboardItem API),
// with a "Copied" note in the island that has a Save button.
async function deliverShot(img, title, wc) {
  await clipboard.write([new ClipboardItem({ 'image/png': new Blob([img.toPNG()], { type: 'image/png' }) })]);
  const { width, height } = img.getSize();
  const thumb = img.resize(width > height * 3 ? { height: 120 } : { width: 340, quality: 'good' }).toDataURL();
  copied({ img: thumb }, {
    title,
    description: `${width}×${height} · paste it anywhere`,
    button: {
      title: 'Save',
      onClick: () => {
        const stamp = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19);
        const file = path.join(app.getPath('downloads'), `Stratos ${hostOf(wc.getURL()) || 'page'} ${stamp}.png`);
        fs.writeFileSync(file, img.toPNG());
        toast({ type: 'success', title: 'Saved to Downloads', description: path.basename(file), button: { title: 'Open', onClick: () => shell.openPath(file) } });
      },
    },
  });
}

async function screenshot(mode = 'visible', rect = null) {
  const t = tabs.get(activeId);
  const wc = t?.view?.webContents;
  if (!wc) return;
  try {
    let img;
    if (mode === 'full') {
      // Whole page, beyond what's on screen (DevTools protocol, like DevTools' "full size screenshot").
      const m = await cdp(wc, 'Page.getLayoutMetrics');
      const size = m?.cssContentSize || m?.contentSize;
      if (!size) throw new Error('page size unavailable');
      const shot = await cdp(wc, 'Page.captureScreenshot', {
        format: 'png', captureBeyondViewport: true,
        clip: { x: 0, y: 0, width: Math.ceil(size.width), height: Math.min(Math.ceil(size.height), 16000), scale: 1 },
      });
      if (!t.device) { try { wc.debugger.detach(); } catch { /* not attached */ } }
      if (!shot?.data) throw new Error('capture failed');
      img = nativeImage.createFromBuffer(Buffer.from(shot.data, 'base64'));
    } else {
      img = await wc.capturePage(rect || undefined);
    }
    if (img.isEmpty()) throw new Error('nothing captured');
    await deliverShot(img, mode === 'full' ? 'Full-page screenshot copied' : rect ? 'Area copied' : 'Screenshot copied', wc);
  } catch (e) { toast({ type: 'error', title: 'Screenshot failed', description: e.message }); }
}

// Area screenshot: a see-through layer over the page with a crosshair; drag a box
// (or click for the whole visible page), Esc to cancel.
let snip = null;
function snipOpen() { return !!snip && snip.getVisible(); }
function startSnip() {
  const t = tabs.get(activeId);
  if (!t?.view || !win) return;
  if (paletteOpen()) closePalette();
  if (!snip) {
    snip = new WebContentsView({
      webPreferences: { preload: preload('snip'), sandbox: true, contextIsolation: true },
    });
    snip.setBackgroundColor('#00000000');
    snip.webContents.loadFile(page('snip.html'));
    snip.webContents.on('blur', () => { if (snipOpen()) endSnip(); });
  }
  snip.setBounds(t.view.getBounds());
  if (typeof snip.setBorderRadius === 'function') snip.setBorderRadius(t.device ? 0 : settings.radius);
  win.contentView.addChildView(snip);
  snip.setVisible(true);
  snip.webContents.send('start');
  snip.webContents.focus();
}
function endSnip() {
  if (!snip) return;
  snip.setVisible(false);
  activeWc()?.focus();
}

async function toggleDevPill() {
  devOn = !devOn;
  await ensureIsland();
  pillState();
}

// The protocol session drops when a page reloads into a new process; when that happens
// forget what was applied so the next layout pass sets it up again.
async function cdp(wc, method, params) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      if (!wc.debugger.isAttached()) {
        wc.debugger.attach('1.3');
        wc.debugger.once('detach', () => {
          const t = wcToTab.get(wc.id);
          if (t?.device) { t.emuKey = null; setTimeout(layout, 50); }
        });
      }
      return await wc.debugger.sendCommand(method, params);
    } catch (e) {
      if (attempt === 1 || wc.isDestroyed()) return null;
      try { wc.debugger.detach(); } catch { /* already gone */ }
      await new Promise((r) => setTimeout(r, 150));
    }
  }
  return null;
}
// Apply (or clear) emulation for a tab at the given on-screen scale.
async function applyDevice(t, scale) {
  const wc = t.view?.webContents;
  if (!wc) return;
  const d = t.device ? DEVICES[t.device] : null;
  const key = d ? `${t.device}|${t.rotated}|${scale.toFixed(3)}` : 'none';
  if ((t.emuKey || 'none') === key) return;
  const uaChanged = (t.emuUa || null) !== (d ? d.ua : null);
  t.emuKey = key;
  if (!d) {
    await cdp(wc, 'Emulation.clearDeviceMetricsOverride');
    await cdp(wc, 'Emulation.setTouchEmulationEnabled', { enabled: false });
    await cdp(wc, 'Emulation.setUserAgentOverride', { userAgent: wc.getUserAgent() });
    try { wc.debugger.detach(); } catch { /* not attached */ }
  } else {
    const [w, h] = t.rotated ? [d.h, d.w] : [d.w, d.h];
    await cdp(wc, 'Emulation.setDeviceMetricsOverride', {
      width: w, height: h, deviceScaleFactor: d.dpr, mobile: true, scale,
      screenOrientation: t.rotated ? { type: 'landscapePrimary', angle: 90 } : { type: 'portraitPrimary', angle: 0 },
    });
    await cdp(wc, 'Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
    await cdp(wc, 'Emulation.setUserAgentOverride', { userAgent: d.ua, platform: 'iPhone' });
  }
  t.emuUa = d ? d.ua : null;
  // Sites pick their mobile/desktop layout from the user agent, so reload when it changes.
  if (uaChanged && isWeb(wc.getURL())) wc.reload();
}
function setDevice(device) {
  const t = tabs.get(activeId);
  if (!t?.view) return;
  if (device === 'rotate') { if (t.device) t.rotated = !t.rotated; } else { t.device = device === 'desktop' ? null : device; if (!t.device) t.rotated = false; }
  layout(); pillState(); applyDevGlow(t);
}

function closeConsole(t) {
  if (!t.devtoolsView) return;
  const v = t.devtoolsView;
  t.devtoolsView = null;
  try { t.view?.webContents.closeDevTools(); } catch { /* gone */ }
  win.contentView.removeChildView(v);
  if (!v.webContents.isDestroyed()) v.webContents.close();
  layout(); pillState();
}
function toggleConsole() {
  const t = tabs.get(activeId);
  if (!t?.view) return;
  if (t.devtoolsView) return closeConsole(t);
  // DevTools rendered into our own view, docked under the page.
  const v = new WebContentsView();
  if (typeof v.setBorderRadius === 'function') v.setBorderRadius(settings.radius);
  t.devtoolsView = v;
  win.contentView.addChildView(v);
  raiseIsland();
  const wc = t.view.webContents;
  wc.setDevToolsWebContents(v.webContents);
  wc.openDevTools({ mode: 'detach', activate: false });
  wc.once('devtools-opened', () => {
    // Open straight on the Console panel.
    v.webContents.executeJavaScript(`(async () => {
      for (let i = 0; i < 40; i++) {
        try { const m = await import('./ui/legacy/legacy.js'); m.InspectorView.InspectorView.instance().showPanel('console'); return; }
        catch { await new Promise((r) => setTimeout(r, 100)); }
      }
    })()`).catch(() => {});
  });
  wc.once('devtools-closed', () => { if (t.devtoolsView === v) closeConsole(t); });
  layout(); pillState();
}

// ---------------------------------------------------------------- menus + keys
function pageMenu(t, p) {
  const wc = t.view.webContents;
  const items = [];
  const sep = { type: 'separator' };
  const nextIdx = () => order.indexOf(t.id) + 1;
  if (p.misspelledWord) {
    for (const s of p.dictionarySuggestions.slice(0, 5)) items.push({ label: s, click: () => wc.replaceMisspelling(s) });
    if (items.length) items.push(sep);
  }
  if (p.linkURL) {
    items.push(
      { label: 'Open Link in New Tab', click: () => createTab({ url: p.linkURL, activate: false, index: nextIdx() }) },
      { label: 'Copy Link', click: () => { const u = stripTracking(p.linkURL); clipboard.writeText(u); copied({ text: u }, { title: 'Link copied' }); } }, sep,
    );
  }
  if (p.mediaType === 'image' && p.srcURL) {
    items.push(
      { label: 'Open Image in New Tab', click: () => createTab({ url: p.srcURL, activate: false, index: nextIdx() }) },
      { label: 'Copy Image', click: () => { wc.copyImageAt(p.x, p.y); copied({ text: p.srcURL }, { title: 'Image copied' }); } },
      { label: 'Save Image', click: () => wc.downloadURL(p.srcURL) }, sep,
    );
  }
  if (p.isEditable) {
    items.push(
      { label: 'Undo', click: () => wc.undo() }, { label: 'Redo', click: () => wc.redo() }, sep,
      { label: 'Cut', click: () => wc.cut() }, { label: 'Copy', click: () => wc.copy() },
      { label: 'Paste', click: () => wc.paste() }, { label: 'Select All', click: () => wc.selectAll() }, sep,
    );
    // Passwords: fill a saved login for this frame's site, or make up a strong password.
    const frame = p.frame;
    const origin = frame && passwords.originOf(frame.origin);
    const isPw = p.formControlType === 'input-password' || p.inputFieldType === 'password';
    if (origin && !passwords.unavailableReason()) {
      let creds = [];
      try { creds = passwords.forOrigin(origin); } catch { /* keyring locked */ }
      if (creds.length) items.push({ label: 'Fill Saved Login', submenu: creds.map((c) => ({ label: c.username || '(no username)', click: () => fillFrame(frame, origin, passwords.get(c.id)) })) });
      if (isPw) items.push({ label: 'Suggest Strong Password', click: () => wc.insertText(passwords.generate()) });
      if (creds.length || isPw) items.push(sep);
    }
  } else if (p.selectionText) {
    const q = p.selectionText.trim();
    items.push(
      { label: 'Copy', click: () => wc.copy() },
      { label: `Search for “${q.length > 24 ? `${q.slice(0, 24)}…` : q}”`, click: () => createTab({ url: SEARCH[settings.search].url.replace('%s', encodeURIComponent(q)), index: nextIdx() }) }, sep,
    );
  }
  items.push(...claudeMenu(t, p));
  items.push(
    { label: 'Back', enabled: wc.navigationHistory.canGoBack(), click: () => wc.navigationHistory.goBack() },
    { label: 'Forward', enabled: wc.navigationHistory.canGoForward(), click: () => wc.navigationHistory.goForward() },
    { label: 'Reload', click: () => wc.reload() }, sep,
    { label: 'Screenshot…', accelerator: 'CmdOrCtrl+Shift+X', click: () => startSnip() },
    { label: 'Full-Page Screenshot', click: () => screenshot('full') }, sep,
    { label: 'Inspect', click: () => wc.inspectElement(p.x, p.y) },
  );
  const extItems = extensions ? extensions.getContextMenuItems(wc, p) : [];
  if (extItems.length) items.push(sep, ...extItems);
  Menu.buildFromTemplate(items).popup({ window: win });
}

function tabMenu(id) {
  const t = tabs.get(id);
  if (!t) return;
  const items = [
    { label: t.pinned ? 'Remove from Essentials' : 'Add to Essentials', accelerator: 'CmdOrCtrl+Shift+D', registerAccelerator: false, click: () => togglePin(id) },
    { label: t.muted ? 'Unmute Tab' : 'Mute Tab', click: () => { t.muted = !t.muted; t.view?.webContents.setAudioMuted(t.muted); push(); } },
    { label: 'Duplicate Tab', click: () => createTab({ url: t.url, wsId: t.wsId ?? activeWs, index: order.indexOf(id) + 1 }) },
    { label: 'Reload Tab', enabled: !!t.view, click: () => t.view?.webContents.reload() },
    { label: 'Copy Link', click: () => { clipboard.writeText(t.url); copied({ text: t.url }, { title: 'Link copied' }); } },
  ];
  if (!t.pinned) {
    const others = order.map((i) => tabs.get(i)).filter((o) => o.id !== id && !o.pinned && o.wsId === t.wsId);
    items.push({ type: 'separator' });
    if (splitMate(t)) items.push({ label: 'Exit Split View', click: () => unsplit(id, true) });
    else if (others.length) items.push({ label: 'Split View With', submenu: others.slice(0, 15).map((o) => ({ label: (o.title || o.url).slice(0, 50), click: () => split(o.id, id) })) });
    if (t.groupId) items.push({ label: 'Remove from Group', click: () => { t.groupId = null; pruneGroups(); push(); save(); } });
    else {
      items.push({ label: 'Add to New Group', click: () => createGroup([id], '') && ui.webContents.send('group-rename', t.groupId) });
      if (groups.length) items.push({ label: 'Add to Group', submenu: groups.map((g) => ({ label: g.name, click: () => { t.groupId = g.id; const last = groupTabs(g.id).filter((x) => x.id !== id).pop(); if (last) { order = order.filter((i) => i !== id); order.splice(order.indexOf(last.id) + 1, 0, id); t.wsId = last.wsId; } push(); save(); } })) });
    }
  }
  if (!t.pinned && workspaces.length > 1) {
    items.push({
      label: 'Move to Workspace',
      submenu: workspaces.filter((w) => w.id !== t.wsId).map((w) => ({
        label: w.name,
        click: () => {
          t.wsId = w.id;
          if (activeId === id) { activeId = null; switchWorkspace(activeWs); }
          push(); save();
        },
      })),
    });
  }
  items.push(
    { type: 'separator' },
    { label: 'Close Tab', click: () => closeTab(id) },
    {
      label: 'Close Other Tabs',
      click: () => { for (const o of [...order]) { const x = tabs.get(o); if (o !== id && !x.pinned && x.wsId === activeWs) closeTab(o); } },
    },
  );
  popup(Menu.buildFromTemplate(items));
}

function wsMenu(wsId) {
  popup(Menu.buildFromTemplate([
    { label: 'Rename Workspace', click: () => { switchWorkspace(wsId); ui.webContents.send('ws-rename'); } },
    { type: 'separator' },
    { label: 'Delete Workspace', enabled: workspaces.length > 1, click: () => deleteWorkspace(wsId) },
  ]));
}

function togglePin(id) {
  const t = tabs.get(id);
  if (!t) return;
  t.pinned = !t.pinned;
  t.wsId = t.pinned ? null : activeWs;
  if (t.pinned) { t.groupId = null; unsplit(t.id, false); }
  if (t.pinned) { t.pinUrl = t.url; t.pinTitle = t.title; } else { delete t.pinUrl; delete t.pinTitle; }
  toast({ type: 'info', title: t.pinned ? 'Added to Essentials' : 'Removed from Essentials', description: 'Ctrl+Shift+D', duration: 2200 });
  push(); save();
}

function activeWc() { return tabs.get(activeId)?.view?.webContents; }

// Find in page lives in the buddy: Ctrl+F turns it into a search box with the match count.
let findOpen = false;
async function openFind() {
  if (!activeWc()) return;
  findOpen = true;
  await ensureIsland();
  island.webContents.send('find', true);
  island.webContents.focus();
}
function closeFind() {
  if (!findOpen) return;
  findOpen = false;
  activeWc()?.stopFindInPage('clearSelection');
  island?.webContents.send('find', false);
  activeWc()?.focus();
}

function cycle(dir) {
  const ids = visibleIds();
  if (!ids.length) return;
  const i = ids.indexOf(activeId);
  activate(ids[(i + dir + ids.length) % ids.length]);
}

function toggleSidebar() { settings.sidebar = !settings.sidebar; overlay = false; push(); save(); animateLayout(); }

function setSetting(key, value) {
  if (!SCHEMA[key] || !SCHEMA[key](value)) return false;
  const prev = settings[key];
  settings[key] = value;
  applyTheme(); layout(); push(); save();
  if (key === 'devRing') for (const t of tabs.values()) applyDevGlow(t);
  if (key === 'islandMedia') islandMedia();
  if (/^ai[A-Z]/.test(key)) claudeInit(); // the panel shows the same choices as Settings
  if (key === 'tabsLayout') { topDrawer = false; overlay = false; }
  if (key === 'islandBuddy' || key === 'breakEvery' || key.startsWith('buddy')) { if (key === 'breakEvery') breakAt = 0; ensureIsland().then(pushIslandConfig); }
  if (key === 'schoolIsland' || key === 'school') { schoolKey = ''; pushSchool(); }
  if (key === 'calSchool' || key === 'school') { calKey = ''; pushCalendar(); }
  // Privacy changes take effect on the current page right away.
  if (['blockAds', 'blockCookies', 'stripParams', 'gpc'].includes(key) && prev !== value) {
    const wc = activeWc();
    if (wc && isWeb(wc.getURL())) wc.reload();
  }
  return true;
}

function setOverlay(on) {
  on = !!on && !settings.sidebar && settings.hoverExpand && settings.tabsLayout !== 'top';
  if (on === overlay || (!on && menuOpen)) return;
  overlay = on;
  // The page shifts over to make room (no covering), with a little spring.
  push();
  animateLayout();
}

function openSettings(section) {
  const hash = typeof section === 'string' && /^[a-z]+$/.test(section) ? `#${section}` : '';
  const existing = order.find((id) => tabs.get(id).url.startsWith('stratos://settings'));
  if (existing != null) {
    activate(existing);
    if (hash) tabs.get(existing).view?.webContents.executeJavaScript(`location.hash = ${JSON.stringify(hash)}`).catch(() => {});
  } else createTab({ url: `stratos://settings/${hash}`, index: nextIndex() });
}

// ---------------------------------------------------------------- extension side panels
// Extensions such as AI helpers and note-takers live in Chrome's side panel. Electron has no
// side panel, so Stratos docks one to the right of the page: the extension's own page in a
// view of its own, under a slim header the sidebar UI draws (name + close).
const SIDE_FILE = path.join(USER, 'side-panels.json');
let sideConf = {};   // extension id -> { onClick, path, enabled }
try { sideConf = JSON.parse(fs.readFileSync(SIDE_FILE, 'utf8')) || {}; } catch { sideConf = {}; }
let sidePanel = null; // { id, name, view, head }
const SIDE_HEAD = 30;
function saveSideConf() { fs.promises.writeFile(SIDE_FILE, JSON.stringify(sideConf)).catch(() => {}); }
function sideManifestPath(ext) {
  const m = ext?.manifest || {};
  return m.side_panel?.default_path || null;
}
// Per-tab options (chrome.sidePanel.setOptions with a tabId): extension id -> Map(tab id -> { enabled, path }).
// They beat the extension's global options on that tab, like in Chrome. Some extensions (ChatGPT)
// turn their panel off everywhere and on only for the tab it was opened in. Kept in memory only.
const sideTabs = new Map();
let sideAway = null; // extension whose per-tab panel was hidden because another tab is showing
function sidePathFor(id, tabId = activeWc()?.id) {
  const ext = session.defaultSession.extensions.getExtension(id);
  if (!ext) return null;
  const c = sideConf[id] || {};
  const t = sideTabs.get(id)?.get(tabId);
  if (t?.enabled === false) return null;
  if (t?.enabled === true || t?.path) return t.path || c.path || sideManifestPath(ext) || null;
  if (c.enabled === false) return null;
  return c.path || sideManifestPath(ext) || null;
}
function extSideIds() {
  try { return session.defaultSession.extensions.getAllExtensions().filter((x) => sidePathFor(x.id) || sideManifestPath(x)).map((x) => x.id); } catch { return []; }
}
// About a third of the page, 300-420px, but never more than 42% so a narrow page stays usable.
function sidePanelWidth(b) { return Math.round(Math.min(420, Math.max(Math.min(300, b.width * 0.42), b.width * 0.34))); }
function placeSidePanel(b) {
  if (!sidePanel) return;
  if (htmlFullscreen) { sidePanel.view.setVisible(false); return; }
  const w = sidePanelWidth(b);
  const x = b.x + b.width - w;
  sidePanel.head = { x, y: b.y, w, h: SIDE_HEAD };
  sidePanel.view.setBounds({ x, y: b.y + SIDE_HEAD, width: w, height: Math.max(0, b.height - SIDE_HEAD) });
  if (typeof sidePanel.view.setBorderRadius === 'function') sidePanel.view.setBorderRadius(settings.radius);
  sidePanel.view.setVisible(true);
}
function openSidePanel(id, tabId) {
  const rel = sidePathFor(id, tabId ?? activeWc()?.id);
  if (!rel) return false;
  const ext = session.defaultSession.extensions.getExtension(id);
  let url;
  try { url = new URL(rel, `chrome-extension://${id}/`).href; } catch { return false; }
  if (!url.startsWith(`chrome-extension://${id}/`)) return false;
  if (sidePanel?.id === id) { if (sidePanel.view.webContents.getURL() !== url) sidePanel.view.webContents.loadURL(url); return true; }
  closeSidePanel(true);
  sideAway = null;
  const view = new WebContentsView({ webPreferences: { session: session.defaultSession, sandbox: true, contextIsolation: true } });
  view.setBackgroundColor('#00000000');
  sidePanel = { id, name: ext?.name || 'Extension', view, head: null };
  win.contentView.addChildView(view);
  if (island && !island.webContents.isDestroyed()) win.contentView.addChildView(island); // buddy stays on top
  // Links the panel opens go to tabs, like in Chrome.
  view.webContents.setWindowOpenHandler(({ url: u }) => { if (/^https?:/i.test(u)) createTab({ url: u, index: nextIndex() }); return { action: 'deny' }; });
  view.webContents.on('before-input-event', (e, input) => { if (handleKey(input)) e.preventDefault(); });
  view.webContents.loadURL(url);
  animateLayout(); push();
  return true;
}
function closeSidePanel(quiet) {
  if (!sidePanel) return;
  if (!quiet) sideAway = null;
  const { view } = sidePanel;
  sidePanel = null;
  try { win.contentView.removeChildView(view); } catch { /* window closing */ }
  if (view !== claudeView && !view.webContents.isDestroyed()) view.webContents.close();
  if (!quiet) { layout(); push(); }
}

// ---------------------------------------------------------------- Claude (from Ember)
// Claude docks in the side-panel spot, like an extension's panel, but it's Stratos' own page.
// Its view is kept when the panel closes, so the conversation is still there next time.
const CLAUDE_ID = 'claude';
let claude = null;
let claudeView = null;
let claudeReady = false;
let claudeQueue = [];
let claudeThemeKey = '';
const wsColor = () => workspaces.find((w) => w.id === activeWs)?.color || '#8b7cf6';
function claudeSend(channel, data) {
  if (!claudeView || claudeView.webContents.isDestroyed()) return;
  if (!claudeReady) { claudeQueue.push([channel, data]); return; }
  claudeView.webContents.send(`claude:${channel}`, data);
}
function claudeThemeData() {
  const t = tabs.get(activeId);
  const page = !t || t.private || !isWeb(t.url) ? '' : (t.title && t.title !== t.url ? t.title : hostOf(t.url));
  return { accent: wsColor(), bg: settings.bg, page: page.length > 34 ? `${page.slice(0, 33)}…` : page };
}
function claudeTheme() {
  if (!claudeView || !claudeReady) return;
  const d = claudeThemeData();
  const k = JSON.stringify(d);
  if (k === claudeThemeKey) return;
  claudeThemeKey = k;
  claudeSend('theme', d);
}
function claudeInit() {
  claudeSend('init', {
    settings: { aiMode: settings.aiMode, aiPermission: settings.aiPermission, aiIncludePage: settings.aiIncludePage, aiModel: settings.aiModel },
    found: !!claude?.status().found, theme: claudeThemeData(),
  });
}
function openClaude() {
  if (!win || win.isDestroyed()) return;
  if (sidePanel?.id === CLAUDE_ID) return;
  closeSidePanel(true);
  sideAway = null;
  if (!claudeView || claudeView.webContents.isDestroyed()) {
    claudeReady = false; claudeQueue = []; claudeThemeKey = '';
    claudeView = new WebContentsView({ webPreferences: { preload: preload('claude'), sandbox: true, contextIsolation: true, spellcheck: true } });
    claudeView.setBackgroundColor(settings.bg);
    const wc = claudeView.webContents;
    wc.setWindowOpenHandler(({ url: u }) => { if (isWeb(u)) createTab({ url: u, index: nextIndex() }); return { action: 'deny' }; });
    wc.on('will-navigate', (e) => e.preventDefault());
    wc.on('before-input-event', (e, input) => { if (handleKey(input)) e.preventDefault(); });
    wc.on('render-process-gone', () => { claudeReady = false; claude?.stop(); });
    wc.loadFile(page('claude.html'));
  }
  sidePanel = { id: CLAUDE_ID, name: 'Claude', view: claudeView, head: null };
  win.contentView.addChildView(claudeView);
  if (island && !island.webContents.isDestroyed()) win.contentView.addChildView(island); // buddy stays on top
  animateLayout(); push();
}
// Cmd+J: Gemini's own site in the side panel, signed in with the same Google account as your tabs.
// It opens with a screenshot of the current page pasted in, so Gemini can see it (not for private tabs).
const GEMINI_ID = 'gemini';
async function toggleGemini() {
  if (!win || win.isDestroyed()) return;
  if (sidePanel?.id === GEMINI_ID) { closeSidePanel(); activeWc()?.focus(); return; }
  const shot = tabs.get(activeId)?.private ? null : await activeWc()?.capturePage().catch(() => null);
  closeSidePanel(true);
  sideAway = null;
  const view = new WebContentsView({ webPreferences: { session: session.defaultSession, sandbox: true, contextIsolation: true } });
  view.setBackgroundColor(settings.bg);
  sidePanel = { id: GEMINI_ID, name: 'Gemini', view, head: null };
  win.contentView.addChildView(view);
  if (island && !island.webContents.isDestroyed()) win.contentView.addChildView(island); // buddy stays on top
  view.webContents.setWindowOpenHandler(({ url: u }) => { if (/^https?:/i.test(u)) createTab({ url: u, index: nextIndex() }); return { action: 'deny' }; });
  view.webContents.on('before-input-event', (e, input) => { if (handleKey(input)) e.preventDefault(); });
  view.webContents.loadURL('https://gemini.google.com/app');
  animateLayout(); push();
  setTimeout(() => { if (!view.webContents.isDestroyed()) view.webContents.focus(); }, 60);
  // Paste once Gemini's prompt box exists (checked every 250 ms, up to 15 s), focused first.
  const FIND_BOX = `(() => { const b = document.querySelector('rich-textarea [contenteditable="true"], div[contenteditable="true"][role="textbox"], .ql-editor[contenteditable="true"]'); if (!b) return false; b.focus(); return true; })()`;
  if (shot && !shot.isEmpty()) view.webContents.once('did-finish-load', async () => {
    for (let i = 0; i < 60; i++) {
      if (view.webContents.isDestroyed()) return;
      if (await view.webContents.executeJavaScript(FIND_BOX).catch(() => false)) {
        clipboard.writeImage(shot);
        view.webContents.focus();
        view.webContents.paste();
        return;
      }
      await new Promise((r) => setTimeout(r, 250));
    }
  });
}
function toggleClaude() {
  if (sidePanel?.id === CLAUDE_ID) { closeSidePanel(); activeWc()?.focus(); return; }
  openClaude();
  setTimeout(() => claudeView?.webContents.focus(), 60);
  claudeSend('quick', 'focus');
}
// Open the panel and ask: 'summarize', 'focus', or { prompt, label }.
function askClaude(q) {
  openClaude();
  setTimeout(() => claudeView?.webContents.focus(), 60);
  claudeSend('quick', q);
}
const CLAUDE_REWRITES = [
  ['Fix spelling & grammar', 'Fix the spelling and grammar of this text. Keep its meaning, tone and formatting.'],
  ['Make it clearer', 'Rewrite this text so it is clearer and easier to read.'],
  ['Make it shorter', 'Make this text more concise without losing anything important.'],
  ['Make it more formal', 'Rewrite this text in a more formal, professional tone.'],
  ['Make it friendlier', 'Rewrite this text in a warmer, friendlier tone.'],
];
async function rewriteWithClaude(wc, instruction, text) {
  toast({ type: 'info', title: 'Claude is rewriting…', duration: 2500 });
  try {
    const out = await claude.quick(`${instruction}\nReturn ONLY the rewritten text, with no preamble, quotes or explanation.\n\nText:\n${text}`);
    if (wc.isDestroyed()) return;
    wc.insertText(String(out || '').trim());
    toast({ type: 'success', title: 'Rewritten by Claude' });
  } catch (e) { toast({ type: 'error', title: 'Claude couldn’t rewrite that', description: String(e.message || e).slice(0, 160) }); }
}
function claudeMenu(t, p) {
  const sep = { type: 'separator' };
  const sel = (p.selectionText || '').trim();
  const short = sel.length > 24 ? `${sel.slice(0, 24)}…` : sel;
  const items = [];
  if (t.private) return items; // Claude can't see private tabs
  if (p.isEditable && sel) {
    items.push({ label: 'Rewrite with Claude', submenu: CLAUDE_REWRITES.map(([label, how]) => ({ label, click: () => rewriteWithClaude(t.view.webContents, how, p.selectionText) })) }, sep);
  } else if (sel) {
    items.push(
      { label: `Ask Claude about “${short}”`, click: () => askClaude({ prompt: `Explain this: "${sel}"` }) },
      { label: 'Translate with Claude', click: () => askClaude({ prompt: `Translate this into English (or into Spanish if it is already English), and briefly note anything idiomatic:\n\n"${sel}"`, label: `Translate “${short}”` }) },
      { label: 'Summarize Selection', click: () => askClaude({ prompt: `Summarize this:\n\n"${sel}"`, label: `Summarize “${short}”` }) }, sep,
    );
  }
  if (p.linkURL && isWeb(p.linkURL)) items.push({ label: 'Ask Claude About This Link', click: () => askClaude({ prompt: `What is at this link and is it worth opening? ${p.linkURL}` }) }, sep);
  if (!p.isEditable && !sel && isWeb(t.url)) {
    items.push(
      { label: 'Summarize Page with Claude', accelerator: 'CmdOrCtrl+Shift+U', click: () => askClaude('summarize') },
      { label: 'Gemini', accelerator: 'CmdOrCtrl+J', click: () => toggleGemini() }, sep,
    );
  }
  return items;
}
function setupClaude() {
  claude = new Claude({
    workDir: path.join(USER, 'claude-workspace'),
    browser: {
      tabs: () => order.map((id) => tabs.get(id)).filter((t) => t && !t.private)
        .map((t) => ({ id: t.id, title: t.title || t.url, url: t.url === NEWTAB ? 'stratos://newtab' : t.url, active: t.id === activeId })),
      wcFor: (id) => {
        const t = tabs.get(id == null ? activeId : Number(id));
        if (!t || t.private) return null;
        ensureView(t);
        return t.view?.webContents || null;
      },
      open: (u, background) => createTab({ url: u, activate: !background, index: nextIndex() }).id,
      activate: (id) => activate(Number(id)),
      close: (id) => closeTab(Number(id)),
      toUrl: (x) => toUrl(x) || String(x),
      bookmarks: (q, n) => { const ql = String(q).toLowerCase(); return bookmarks.filter((b) => (b.title || '').toLowerCase().includes(ql) || b.url.toLowerCase().includes(ql)).slice(0, n); },
      history: (q, n) => queryHistory(q).slice(0, n),
      settings: () => settings,
      accent: wsColor,
      send: (ev) => claudeSend('event', ev),
    },
  });
  claude.start().catch((e) => dlog('[claude] could not start', e.message));
  const fromPanel = (e) => claudeView && e.sender === claudeView.webContents;
  const onP = (name, fn) => ipcMain.on(`claude:${name}`, (e, ...a) => { if (fromPanel(e)) fn(...a); });
  onP('ready', () => {
    claudeReady = true; claudeThemeKey = '';
    claudeInit();
    claudeThemeKey = JSON.stringify(claudeThemeData());
    const q = claudeQueue; claudeQueue = [];
    for (const [c, d] of q) claudeSend(c, d);
  });
  onP('ask', (a) => { if (a && typeof a.prompt === 'string' && a.prompt.trim()) claude.ask({ prompt: a.prompt.slice(0, 100000), mode: a.mode, includePage: a.includePage !== false }); });
  onP('stop', () => claude.stop());
  onP('reset', () => claude.reset());
  onP('confirm', (id, allow) => claude.answerConfirm(String(id), !!allow));
  onP('set', (k, v) => { if (/^ai[A-Z]/.test(k)) setSetting(k, v); });
  onP('open', (u) => { if (isWeb(u)) createTab({ url: u, index: nextIndex() }); });
  onP('focusPage', () => activeWc()?.focus());
}
function setupSidePanels() {
  const api = extensions.ctx.router.apiHandler();
  // Only the extension itself (its pages or its service worker) may drive its panel.
  const own = (ev) => {
    const id = ev.extension?.id;
    const where = ev.type === 'service-worker' ? ev.sender?.scope : ev.sender?.getURL?.();
    return !!id && typeof where === 'string' && where.startsWith(`chrome-extension://${id}/`);
  };
  const handle = (name, fn) => api(name, (ev, ...args) => (own(ev) ? fn(ev, ...args) : undefined));
  const conf = (id) => (sideConf[id] ||= {});
  handle('sidePanel.setPanelBehavior', ({ extension }, b = {}) => {
    if (typeof b.openPanelOnActionClick === 'boolean') { conf(extension.id).onClick = b.openPanelOnActionClick; saveSideConf(); }
  });
  handle('sidePanel.getPanelBehavior', ({ extension }) => ({ openPanelOnActionClick: !!sideConf[extension.id]?.onClick }));
  handle('sidePanel.setOptions', ({ extension }, o = {}) => {
    const c = conf(extension.id);
    // Options for one tab. Stratos shows one panel at a time: a panel turned off for the tab
    // being looked at hides, and comes back when its tab is shown again (Chrome does the same).
    if (o.tabId != null) {
      if (!sideTabs.has(extension.id)) sideTabs.set(extension.id, new Map());
      const m = sideTabs.get(extension.id);
      const t = { ...(m.get(o.tabId) || {}) };
      if (typeof o.path === 'string') t.path = o.path.slice(0, 500);
      if (typeof o.enabled === 'boolean') t.enabled = o.enabled;
      m.set(o.tabId, t);
      if (o.tabId === activeWc()?.id) {
        if (t.enabled === false && sidePanel?.id === extension.id) { closeSidePanel(true); sideAway = extension.id; layout(); }
        else if (t.enabled === true && !sidePanel && sideAway === extension.id) openSidePanel(extension.id, o.tabId);
      }
      push();
      return;
    }
    if (typeof o.path === 'string') c.path = o.path.slice(0, 500);
    if (typeof o.enabled === 'boolean') c.enabled = o.enabled;
    saveSideConf();
    if (c.enabled === false && sidePanel?.id === extension.id) closeSidePanel();
    push();
  });
  handle('sidePanel.getOptions', ({ extension }, o = {}) => {
    const c = sideConf[extension.id] || {};
    const t = o.tabId != null ? sideTabs.get(extension.id)?.get(o.tabId) : null;
    if (t) return { path: t.path || c.path || sideManifestPath(extension) || undefined, enabled: t.enabled !== false };
    return { path: c.path || sideManifestPath(extension) || undefined, enabled: c.enabled !== false };
  });
  handle('sidePanel.open', ({ extension }, o = {}) => {
    if (!openSidePanel(extension.id, o.tabId ?? activeWc()?.id)) throw new Error('No active side panel for this tab');
  });

  // chrome.debugger, for extensions that asked for it in their manifest. Only web pages in
  // tabs can be attached to (never Stratos' own pages), and the user is told when it starts.
  const attached = new Map(); // webContents id -> extension id
  const told = new Map();     // extension:tab -> when the user was last told
  const webOk = (u) => /^https?:/i.test(u) || u === 'about:blank';
  // Commands that reach past the one page (other targets, the browser, files on disk).
  const BLOCKED = /^(Browser|Target|SystemInfo|Storage|Tethering|IO)\.|^Page\.setDownloadBehavior$/;
  const tabFor = (target, extension) => {
    if (!extension.manifest.permissions?.includes('debugger')) throw new Error('This extension cannot use the debugger');
    const wc = target?.tabId != null ? webContents.fromId(target.tabId) : null;
    if (!wc || wc.isDestroyed() || !wcToTab.has(wc.id)) throw new Error(`No tab with id: ${target?.tabId}`);
    if (!webOk(wc.getURL())) throw new Error('Cannot access contents of the page');
    return wc;
  };
  handle('debugger.attach', ({ extension }, target, version) => {
    const wc = tabFor(target, extension);
    if (attached.has(wc.id)) throw new Error(`Another debugger is already attached to the tab with id: ${wc.id}.`);
    wc.debugger.attach(typeof version === 'string' ? version : '1.3');
    attached.set(wc.id, extension.id);
    const tabId = wc.id;
    const onMsg = (_e, method, params) => extensions.ctx.router.sendEvent(extension.id, 'debugger.onEvent', { tabId }, method, params);
    // Like Chrome: the moment the tab heads anywhere but the web (Stratos' own pages, files),
    // the extension is let go.
    const onNav = (d) => { if (d.isMainFrame && !webOk(d.url)) { try { wc.debugger.detach(); } catch { /* gone */ } } };
    wc.on('did-start-navigation', onNav);
    const onDetach = (_e, reason) => {
      attached.delete(tabId);
      wc.debugger.removeListener('message', onMsg);
      if (!wc.isDestroyed()) wc.removeListener('did-start-navigation', onNav);
      extensions.ctx.router.sendEvent(extension.id, 'debugger.onDetach', { tabId }, reason === 'target closed' ? 'target_closed' : 'canceled_by_user');
    };
    wc.debugger.on('message', onMsg);
    wc.debugger.once('detach', onDetach);
    const k = `${extension.id}:${tabId}`;
    if (Date.now() - (told.get(k) || 0) > 10 * 60 * 1000) {
      told.set(k, Date.now());
      toast({ type: 'info', title: `${extension.name} is controlling this tab`, description: 'It can read the page and click or type for you.' });
    }
  });
  handle('debugger.detach', ({ extension }, target) => {
    const wc = target?.tabId != null ? webContents.fromId(target.tabId) : null;
    if (!wc || attached.get(wc.id) !== extension.id) throw new Error('Debugger is not attached to the tab');
    wc.debugger.detach();
  });
  handle('debugger.sendCommand', async ({ extension }, target, method, params) => {
    const wc = target?.tabId != null ? webContents.fromId(target.tabId) : null;
    if (!wc || wc.isDestroyed() || attached.get(wc.id) !== extension.id) throw new Error('Debugger is not attached to the tab');
    if (!webOk(wc.getURL())) { try { wc.debugger.detach(); } catch { /* gone */ } throw new Error('Cannot access contents of the page'); }
    if (BLOCKED.test(String(method))) throw new Error(`'${method}' is not allowed`);
    // Navigating straight to a non-web address would slip past the check above.
    if (/^Page\.navigate$/.test(method) && !webOk(String(params?.url || ''))) throw new Error('Cannot navigate there');
    return wc.debugger.sendCommand(String(method), params || {});
  });
  handle('debugger.getTargets', () => order.map((id) => tabs.get(id)).filter((t) => t?.view && !t.view.webContents.isDestroyed()).map((t) => {
    const wc = t.view.webContents;
    return { id: String(wc.id), tabId: wc.id, type: 'page', title: wc.getTitle(), url: wc.getURL(), attached: attached.has(wc.id) };
  }));
  handle('sidePanel.close', ({ extension }) => { if (sidePanel?.id === extension.id) closeSidePanel(); if (sideAway === extension.id) sideAway = null; });
  // Clicking an extension that lives in a side panel toggles the panel (Chrome does this when
  // the extension asks for it; Stratos also does it when there's nothing else to open).
  const ba = extensions.api.browserAction;
  const click = ba.activateClick.bind(ba);
  ba.activateClick = (details) => {
    const id = details?.extensionId;
    const hasPanel = id && sidePathFor(id);
    if (hasPanel) {
      const listening = (extensions.ctx.router.listeners.get('browserAction.onClicked') || []).some((l) => l.extensionId === id);
      const popupUrl = (() => { try { return ba.getPopupUrl(id, details.tabId); } catch { return null; } })();
      if (sideConf[id]?.onClick || (!popupUrl && !listening)) {
        if (sidePanel?.id === id) closeSidePanel(); else openSidePanel(id);
        return;
      }
    }
    return click(details);
  };
  session.defaultSession.extensions.on('extension-unloaded', (_e, ext) => { if (sidePanel?.id === ext.id) closeSidePanel(); if (sideAway === ext.id) sideAway = null; sideTabs.delete(ext.id); delete sideConf[ext.id]; saveSideConf(); push(); });
}

// Popup menus would otherwise collapse the hover sidebar the moment they open.
function popup(menu) {
  menuOpen = true;
  menu.popup({ window: win, callback: () => { menuOpen = false; ui.webContents.send('menu-closed'); } });
}
function applyTheme() {
  nativeTheme.themeSource = settings.darkMode ? 'dark' : 'light';
  if (win && !win.isDestroyed()) win.setBackgroundColor(settings.bg);
  if (ui) ui.setBackgroundColor(settings.bg);
}

// Chrome's zoom steps; Ctrl +/- walks them and the buddy shows the size.
const ZOOM_STEPS = [25, 33, 50, 67, 75, 80, 90, 100, 110, 125, 150, 175, 200, 250, 300, 400, 500];
function zoom(delta) {
  const wc = activeWc();
  if (!wc) return;
  const cur = Math.round(wc.getZoomFactor() * 100);
  let next = 100;
  if (delta > 0) next = ZOOM_STEPS.find((z) => z > cur + 1) ?? 500;
  else if (delta < 0) next = [...ZOOM_STEPS].reverse().find((z) => z < cur - 1) ?? 25;
  wc.setZoomFactor(next / 100);
  showZoom(next);
}
function showZoom(pct) {
  ensureIsland().then(() => island?.webContents.send('zoom', pct));
}

function nextIndex() {
  const a = tabs.get(activeId);
  return a && !a.pinned && a.wsId === activeWs ? order.indexOf(activeId) + 1 : undefined;
}

// Ctrl+T and the + button: the search popup or a plain new tab page, as the user picked.
function openNew() {
  if (settings.newTabOpens === 'page') return newTab();
  if (paletteOpen()) closePalette(); else openPalette();
}
// ---------------------------------------------------------------- private tabs (Ctrl+Shift+N)
// Private tabs use their own session kept only in memory: no history, cookies, logins, cache or
// saved passwords survive. When the last private tab closes, everything it had is wiped.
let privSes = null;
let internalPageFn = null;
function privateSession() {
  if (privSes) return privSes;
  privSes = session.fromPartition('stratos-private'); // no "persist:", so nothing goes to disk
  if (chromeUA) privSes.setUserAgent(chromeUA);
  if (internalPageFn) for (const sch of ['stratos', 'strata', 'drift']) privSes.protocol.handle(sch, internalPageFn);
  setupPrivacy(privSes);
  return privSes;
}
function openPrivate(url) {
  const first = ![...tabs.values()].some((x) => x.private);
  createTab({ url: url || NEWTAB, private: true, index: nextIndex() });
  if (!url) { setTimeout(() => ui.webContents.send('focus-url'), 30); ui.webContents.focus(); }
  if (first) toast({ type: 'info', title: 'Private tab', description: 'Nothing from private tabs is saved. Close them all and it\'s gone.', duration: 4500 });
}
async function endPrivate() {
  if (!privSes) return;
  try {
    await privSes.clearStorageData();
    await privSes.clearCache();
    await privSes.clearAuthCache();
    await privSes.clearHostResolverCache();
  } catch { /* already gone */ }
}
const inPrivate = () => !!tabs.get(activeId)?.private;

function newTab() {
  createTab({ index: settings.newTabPosition === 'next' ? nextIndex() : undefined, private: inPrivate() });
  setTimeout(() => ui.webContents.send('focus-url'), 30);
  ui.webContents.focus();
}

function handleKey(input) {
  if (input.type !== 'keyDown') return false;
  const c = input.control || input.meta;
  const s = input.shift;
  const a = input.alt;
  const k = input.key.toLowerCase();
  const wc = activeWc();
  if (c && !s && k === 't') { openNew(); return true; }
  if (c && s && k === 'n') { openPrivate(); return true; }
  if (c && s && k === 't') { const r = closedTabs.pop(); if (r) createTab({ url: r.url, wsId: r.wsId, pinned: r.pinned }); return true; }
  if (c && k === 'w') { closeTab(activeId); return true; }
  if ((c && k === 'l') || (a && k === 'd') || k === 'f6') { ui.webContents.focus(); ui.webContents.send('focus-url'); return true; }
  if ((c && k === 'r') || k === 'f5') { if (s) wc?.reloadIgnoringCache(); else wc?.reload(); return true; }
  if (c && k === 'tab') { cycle(s ? -1 : 1); return true; }
  if (c && !s && k === 'b') { toggleSidebar(); return true; }
  if (c && s && k === 's') { toggleShields(); return true; }
  if (a && k === 'arrowleft') { wc?.navigationHistory.goBack(); return true; }
  if (a && k === 'arrowright') { wc?.navigationHistory.goForward(); return true; }
  if (c && /^[1-9]$/.test(k)) { const ids = visibleIds(); const id = k === '9' ? ids[ids.length - 1] : ids[Number(k) - 1]; if (id != null) activate(id); return true; }
  if (k === 'f12' || (c && s && (k === 'i' || k === 'j'))) { toggleConsole(); return true; }
  if (c && (k === '=' || k === '+')) { zoom(0.5); return true; }
  if (c && k === '-') { zoom(-0.5); return true; }
  if (c && k === '0') { zoom(0); return true; }
  if (c && k === 'f') { openFind(); return true; }
  if (c && s && k === 'd') { togglePin(activeId); return true; }
  if (c && !s && k === 'd') { toggleDevPill(); return true; }
  if (c && s && k === 'x') { startSnip(); return true; }
  if (c && k === 'q') { app.quit(); return true; }
  if (c && k === ',') { openSettings(); return true; }
  // Claude: Ctrl+J asks about the page, Ctrl+Shift+U summarizes it, Ctrl+Shift+. shows/hides the panel
  if (c && !s && k === 'j') { toggleGemini(); return true; }
  if (c && s && k === 'u') { if (!tabs.get(activeId)?.private) askClaude('summarize'); return true; }
  if (c && s && (input.code === 'Period' || k === '.' || k === '>')) { toggleClaude(); return true; }
  if (k === 'escape' && wc?.isLoading()) { wc.stop(); return false; }
  return false;
}

function toggleShields() {
  const t = tabs.get(activeId);
  const host = t && isWeb(t.url) ? hostOf(t.url) : '';
  if (!host) return;
  if (shieldsOff.has(host)) shieldsOff.delete(host); else shieldsOff.add(host);
  const up = !shieldsOff.has(host);
  toast({ type: up ? 'success' : 'warning', title: up ? 'Shields up' : 'Shields down', description: up ? `Blocking ads & trackers on ${host}` : `Ads & trackers allowed on ${host}` });
  push(); save();
  t.view?.webContents.reload();
}

// ---------------------------------------------------------------- IPC from the sidebar UI
function setupIpc() {
  const on = (name, fn) => ipcMain.on(`ui:${name}`, (e, ...args) => {
    if (ui && e.sender === ui.webContents) fn(...args);
  });
  on('ready', () => push());
  on('navigate', (text) => {
    const ask = String(text || '').match(/^\s*(?:\?|@claude)\s+([\s\S]+)/i);
    if (ask) { askClaude({ prompt: ask[1].trim() }); return; }
    const url = toUrl(text);
    const wc = activeWc();
    if (url && wc) { wc.loadURL(url).catch(() => {}); wc.focus(); }
  });
  on('newTab', () => openNew());
  on('newPrivate', () => openPrivate());
  on('activate', (id) => activate(id));
  on('close', (id) => closeTab(id));
  on('back', () => activeWc()?.navigationHistory.goBack());
  on('forward', () => activeWc()?.navigationHistory.goForward());
  on('reload', () => { const wc = activeWc(); if (wc?.isLoading()) wc.stop(); else wc?.reload(); });
  on('focusPage', () => activeWc()?.focus());
  on('toggleSidebar', toggleSidebar);
  on('setTheme', (t) => { for (const [k, v] of Object.entries(t || {})) setSetting(k, v); });
  on('set', (k, v) => setSetting(k, v));
  on('hover', (v) => setOverlay(v));
  // Open the collapsed sidebar over the page on request (its extensions button), even with
  // hover-to-expand off; moving away collapses it as usual.
  on('peek', () => { if (settings.sidebar || settings.tabsLayout === 'top' || overlay) return; overlay = true; push(); animateLayout(); });
  on('openSettings', (section) => openSettings(section));
  on('closeSidePanel', () => closeSidePanel());
  on('reloadSidePanel', () => { if (sidePanel?.id === CLAUDE_ID) { claude?.reset(); claudeView?.webContents.reload(); claudeReady = false; } else sidePanel?.view.webContents.reload(); });
  on('toggleClaude', () => toggleClaude());
  // macOS buttons follow the sidebar's dots: { x, y } of the dots' middle-left, or null to hide.
  on('winctl', (r) => {
    if (process.platform !== 'darwin' || !win || win.isDestroyed()) return;
    if (!r || !Number.isFinite(r.x) || !Number.isFinite(r.y)) { win.setWindowButtonVisibility(false); return; }
    win.setWindowButtonPosition({ x: Math.max(0, Math.round(r.x)), y: Math.max(0, Math.round(r.y - 8)) });
    win.setWindowButtonVisibility(true);
  });
  on('history', (q) => ui.webContents.send('history', queryHistory(q)));
  on('historyOpen', (url) => { if (isWeb(url)) createTab({ url, index: nextIndex() }); });
  on('historyRemove', (url) => { history = history.filter((h) => h.url !== url); saveHistory(); ui.webContents.send('history-changed'); });
  on('historyClear', () => { history = []; saveHistory(); ui.webContents.send('history-changed'); toast({ type: 'success', title: 'History cleared' }); });
  on('media', async (a) => ui.webContents.send('media', await mediaInfo(a || 'info')));
  on('mediaMute', (id) => { const t = tabs.get(id); if (t?.view) { t.muted = !t.muted; t.view.webContents.setAudioMuted(t.muted); push(); } });
  on('openWebStore', () => createTab({ url: 'https://chromewebstore.google.com/category/extensions', index: nextIndex() }));
  on('restart', () => { writeState(); app.relaunch(); app.exit(0); });
  on('tabMenu', tabMenu);
  on('group', (a) => { if (a && Array.isArray(a.ids)) { const g = createGroup(a.ids.map(Number), a.name); if (g && !a.name) ui.webContents.send('group-rename', g.id); } });
  on('groupMenu', (gid) => groupMenu(gid));
  on('groupToggle', (gid) => { const g = groupOf(gid); if (g) { g.collapsed = !g.collapsed; push(); save(); } });
  on('groupRename', (a) => { const g = groupOf(a?.id); if (g && typeof a.name === 'string') { g.name = a.name.trim().slice(0, 40) || g.name; push(); save(); } });
  on('split', (a) => { if (a) split(Number(a.a), Number(a.b)); });
  on('unsplit', (id) => unsplit(Number(id), true));
  on('paneFocus', (id) => { const t = tabs.get(Number(id)); if (t && splitMate(t)?.id === activeId) { activeId = t.id; lastActive[activeWs] = t.id; t.view?.webContents.focus(); push(); } });
  on('drawer', (v) => { topDrawer = !!v && settings.tabsLayout === 'top'; layout(); push(); });
  on('wsMenu', wsMenu);
  on('switchWs', switchWorkspace);
  on('addWs', () => addWorkspace(true));
  on('updateWs', (u) => {
    const w = workspaces.find((x) => x.id === u.id);
    if (!w) return;
    if (typeof u.name === 'string' && u.name.trim()) w.name = u.name.trim().slice(0, 40);
    if (typeof u.icon === 'string' && wsIcons.NAMES.includes(u.icon)) w.icon = u.icon;
    if (isColor(u.color)) w.color = u.color;
    push(); save();
  });
  on('toggleShields', toggleShields);
  on('setSearch', (k) => setSetting('search', k));
  on('updateLists', () => loadEngine(true));
  on('find', (text, opts) => { const wc = activeWc(); if (wc && text) wc.findInPage(text, opts); else wc?.stopFindInPage('clearSelection'); });
  on('stopFind', () => activeWc()?.stopFindInPage('clearSelection'));
  on('reorder', ({ id, targetId, after, pinned }) => {
    const t = tabs.get(id);
    if (!t) return;
    if (!!pinned !== t.pinned) {
      if (pinned) { t.pinUrl = t.url; t.pinTitle = t.title; } else { delete t.pinUrl; delete t.pinTitle; }
    }
    t.pinned = !!pinned;
    t.wsId = t.pinned ? null : activeWs;
    if (t.pinned) { t.groupId = null; unsplit(t.id, false); } else if (targetId != null) t.groupId = tabs.get(targetId)?.groupId || null;
    if (t.groupId == null && targetId == null) t.groupId = null;
    order = order.filter((i) => i !== id);
    let idx = targetId != null ? order.indexOf(targetId) : -1;
    if (idx === -1) order.push(id); else order.splice(after ? idx + 1 : idx, 0, id);
    push(); save();
  });
  on('win', (action) => {
    if (action === 'close') win.close();
    else if (action === 'min') win.minimize();
    else if (action === 'max') { if (win.isMaximized()) win.unmaximize(); else win.maximize(); }
  });
  on('openDownload', (id) => { const d = downloads.find((x) => x.id === id); if (d) shell.openPath(d.path); });
  on('showDownload', (id) => { const d = downloads.find((x) => x.id === id); if (d) shell.showItemInFolder(d.path); });
  on('clearDownloads', () => { for (let i = downloads.length - 1; i >= 0; i--) if (downloads[i].state !== 'progressing') downloads.splice(i, 1); push(); });

  const fromIsland = (e) => island && e.sender === island.webContents;
  ipcMain.on('island:action', (e, id) => {
    if (!fromIsland(e)) return;
    toastActions.get(id)?.();
    toastActions.delete(id);
  });
  ipcMain.on('island:size', (e, w, h) => {
    if (!fromIsland(e)) return;
    islandSize = { w: Math.max(0, Math.min(600, +w || 0)), h: Math.max(0, Math.min(400, +h || 0)) };
    placeIsland();
  });
  ipcMain.on('island:hideMedia', (e) => {
    if (!fromIsland(e)) return;
    setSetting('islandMedia', false);
    toast({ type: 'info', title: 'Media pill hidden', description: 'Turn it back on in Settings', button: { title: 'Undo', onClick: () => setSetting('islandMedia', true) } });
  });
  ipcMain.on('island:screenshot', (e) => { if (fromIsland(e)) startSnip(); });
  ipcMain.on('island:find', (e, text, opts) => {
    if (!fromIsland(e) || !findOpen) return;
    const wc = activeWc();
    if (!wc) return;
    const o = opts && typeof opts === 'object' ? { findNext: !!opts.findNext, forward: opts.forward !== false } : {};
    if (typeof text === 'string' && text) wc.findInPage(text.slice(0, 200), o);
    else { wc.stopFindInPage('clearSelection'); island.webContents.send('found', null); }
  });
  ipcMain.on('island:findClose', (e) => { if (fromIsland(e)) closeFind(); });
  ipcMain.on('island:zoom', (e, d) => { if (fromIsland(e)) zoom(Number(d) || 0); });
  ipcMain.on('island:calendar', (e) => { if (fromIsland(e)) openCalendar(); });
  ipcMain.on('island:classes', (e) => { if (fromIsland(e)) openClasses(); });
  ipcMain.on('island:taskToggle', (e, id) => { if (fromIsland(e)) taskToggle(id); });
  ipcMain.on('island:taskAdd', (e, title) => { if (fromIsland(e)) taskAdd(title, null, false); });
  ipcMain.on('island:taskStop', (e) => { if (fromIsland(e)) { stopPowerSchoolImport(); stopSchoologyImport(); islandTask(null); } });
  ipcMain.on('island:hideBuddy', (e) => {
    if (!fromIsland(e)) return;
    setSetting('islandBuddy', false);
    toast({ type: 'info', title: 'Buddy hidden', description: 'Bring it back in Settings › Look & Feel', button: { title: 'Undo', onClick: () => setSetting('islandBuddy', true) } });
  });
  // the pointer over a tab or the browser chrome, for the buddy's eyes
  ipcMain.on('drift:pointer', (e, x, y) => {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    if (ui && e.sender === ui.webContents) return relayPointer(ui, x, y);
    const t = tabOf(e.sender);
    if (t && e.senderFrame === e.sender.mainFrame) relayPointer(t.view, x, y);
  });
  ipcMain.on('snip:done', async (e, r) => {
    if (!snip || e.sender !== snip.webContents) return;
    endSnip();
    const ok = r && [r.x, r.y, r.width, r.height].every(Number.isFinite) && r.width >= 4 && r.height >= 4;
    await new Promise((res) => setTimeout(res, 60)); // let the layer go before capturing
    screenshot('visible', ok ? { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) } : null);
  });
  ipcMain.on('snip:cancel', (e) => { if (snip && e.sender === snip.webContents) endSnip(); });
  ipcMain.on('island:media', async (e, id, action) => {
    if (!fromIsland(e) || !tabs.has(id)) return;
    if (action === 'open') { activate(id); return; }
    if (!['toggle', 'back', 'forward', 'next', 'prev'].includes(action)) return;
    await mediaInfo({ id, do: action });
    setTimeout(islandMedia, 150);
  });
  // Text copied in a page (selection or text field).
  ipcMain.on('drift:copied', (e, text) => {
    if (![...tabs.values()].some((t) => t.view?.webContents === e.sender)) return;
    if (typeof text === 'string' && text.trim()) copied({ text: text.slice(0, 300) });
  });

  // From the island's developer bar only.
  ipcMain.on('island:dev', (e, action) => {
    if (!island || e.sender !== island.webContents) return;
    if (['desktop', 'phone', 'tablet', 'rotate'].includes(action)) setDevice(action);
    else if (action === 'console') toggleConsole();
    else if (action === 'reload') { activeWc()?.reloadIgnoringCache(); toast({ type: 'info', title: 'Hard reload', description: 'Reloaded without cache' }); }
    else if (action === 'shot') startSnip();
    else if (action === 'close') toggleDevPill();
  });

  // From the Ctrl+T overlay only.
  const fromPalette = (e) => palette && e.sender === palette.webContents;
  ipcMain.handle('palette:query', async (e, q) => (fromPalette(e) ? paletteQuery(q || '') : []));
  ipcMain.handle('palette:suggest', async (e, q) => (fromPalette(e) ? suggestRows(String(q || '')) : []));
  ipcMain.on('palette:close', (e) => { if (fromPalette(e)) closePalette(); });
  // The permission popup: its answer, and how tall it wants to be.
  const fromPerm = (e) => !!permView && e.sender === permView.webContents;
  ipcMain.on('perm:answer', (e, ok, devices) => { if (fromPerm(e) && permCurrent) permCurrent.done(!!ok, devices && typeof devices === 'object' ? devices : null); });
  ipcMain.on('perm:size', (e, h) => { if (fromPerm(e) && Number.isFinite(h)) placePermission(Math.max(120, Math.min(h, 700))); });
  // Which camera and microphone you picked, for the page's getUserMedia (tab preload).
  ipcMain.on('perm:devices', (e) => { e.returnValue = originOf(e.sender.getURL()) ? permStore.devices : {}; });
  ipcMain.on('palette:go', (e, r) => {
    if (!fromPalette(e) || !r) return;
    closePalette();
    if (r.type === 'tab') return activate(r.value);
    if (r.type === 'newtab') return newTab();
    if (r.type === 'schoology') return openClasses();
    if (r.type === 'claude') return askClaude(String(r.value || '').trim() ? { prompt: String(r.value).slice(0, 20000) } : 'focus');
    const url = r.type === 'search' ? SEARCH[settings.search].url.replace('%s', encodeURIComponent(r.value)) : toUrl(r.value);
    if (url) createTab({ url, index: settings.newTabPosition === 'next' ? nextIndex() : undefined, private: inPrivate() });
  });

  // From stratos://settings only.
  // (the first-run setup page, stratos://welcome, uses a few of the same calls)
  const fromSettings = (e) => /^stratos:\/\/(settings|welcome)(\/|$)/.test(e.sender.getURL());
  const settingsInfo = () => ({
    settings, workspaces, activeWs, forceDarkActive,
    searchEngines: Object.fromEntries(Object.entries(SEARCH).map(([k, v]) => [k, v.name])),
    shieldsOff: [...shieldsOff], engineReady: !!engine,
    version: app.getVersion(), electron: process.versions.electron, chrome: process.versions.chrome,
    claude: claude ? claude.status() : { found: false },
    whatsNew: whatsNew(),
  });
  ipcMain.handle('settings:get', (e) => (fromSettings(e) ? settingsInfo() : null));
  ipcMain.on('settings:welcomeDone', (e) => { if (/^stratos:\/\/welcome/.test(e.sender.getURL())) e.sender.loadURL(NEWTAB); });
  ipcMain.on('settings:welcome', (e) => { if (fromSettings(e)) createTab({ url: 'stratos://welcome/', index: nextIndex() }); });
  ipcMain.handle('settings:update', (e) => (fromSettings(e) ? updater.state : null));
  ipcMain.handle('settings:updateCheck', (e) => { if (fromSettings(e)) updater.check(); return fromSettings(e) ? updater.state : null; });
  ipcMain.handle('settings:updateInstall', (e) => (fromSettings(e) ? updater.install() : false));
  ipcMain.handle('settings:set', (e, k, v) => (fromSettings(e) ? setSetting(k, v) : false));
  ipcMain.handle('settings:ws', (e, a) => {
    if (!fromSettings(e) || !a) return null;
    const w = workspaces.find((x) => x.id === a.id);
    if (a.action === 'add') addWorkspace(false);
    else if (a.action === 'delete' && w) deleteWorkspace(w.id);
    else if (a.action === 'update' && w) {
      if (typeof a.name === 'string' && a.name.trim()) w.name = a.name.trim().slice(0, 40);
      if (typeof a.icon === 'string' && wsIcons.NAMES.includes(a.icon)) w.icon = a.icon;
      if (isColor(a.color)) w.color = a.color;
      push(); save();
    }
    return settingsInfo();
  });
  ipcMain.handle('settings:unshield', (e, host) => { if (fromSettings(e)) { shieldsOff.delete(host); push(); save(); } return fromSettings(e) ? settingsInfo() : null; });
  ipcMain.handle('settings:extensions', (e) => (fromSettings(e)
    ? session.defaultSession.extensions.getAllExtensions().map((x) => ({ id: x.id, name: x.name, version: x.version, description: x.manifest.description || '' }))
    : null));
  ipcMain.handle('settings:removeExtension', async (e, id) => {
    if (!fromSettings(e)) return false;
    const name = session.defaultSession.extensions.getExtension(id)?.name || 'Extension';
    try { await uninstallExtension(id, { session: session.defaultSession }); } catch { session.defaultSession.extensions.removeExtension(id); }
    toast({ type: 'info', title: 'Extension removed', description: name });
    return true;
  });
  ipcMain.on('settings:openClaude', (e) => { if (fromSettings(e)) askClaude('focus'); });
  ipcMain.on('settings:openWebStore', (e) => { if (fromSettings(e)) createTab({ url: 'https://chromewebstore.google.com/category/extensions' }); });
  ipcMain.handle('settings:clearHistory', (e) => { if (!fromSettings(e)) return false; history = []; saveHistory(); toast({ type: 'success', title: 'History cleared' }); return true; });
  ipcMain.on('settings:toast', (e, t) => { if (fromSettings(e) && t && typeof t.title === 'string') toast({ type: ['success', 'info', 'warning', 'error'].includes(t.type) ? t.type : 'success', title: t.title.slice(0, 120), description: typeof t.description === 'string' && t.description ? t.description.slice(0, 200) : undefined }); });
  ipcMain.handle('settings:clearData', async (e) => {
    if (!fromSettings(e)) return false;
    await session.defaultSession.clearCache();
    await session.defaultSession.clearStorageData();
    toast({ type: 'success', title: 'Browsing data cleared' });
    return true;
  });
  ipcMain.handle('settings:updateLists', async (e) => { if (fromSettings(e)) await loadEngine(true); return fromSettings(e) ? settingsInfo() : null; });
  ipcMain.on('settings:restart', (e) => { if (fromSettings(e)) { writeState(); app.relaunch(); app.exit(0); } });

  // From the built-in new tab page only.
  const fromNewtab = (e) => e.sender.getURL().startsWith('stratos://');
  ipcMain.on('newtab:navigate', (e, text) => { if (fromNewtab(e)) { const url = toUrl(text); if (url) e.sender.loadURL(url); } });
  ipcMain.handle('newtab:info', (e) => (fromNewtab(e)
    ? { totalBlocked: settings.totalBlocked, search: SEARCH[settings.search].name, ws: workspaces.find((w) => w.id === activeWs), bg: settings.bg, school: schoolState(), ntBg: newtabBg(), private: !!tabOf(e.sender)?.private }
    : null));
  ipcMain.handle('newtab:school', (e) => (fromNewtab(e) ? schoolState() : null));
  // The new tab page's search box gets the same suggestions as Ctrl+T (that page only).
  const isNewtab = (e) => /^stratos:\/\/newtab(\/|$)/.test(e.sender.getURL());
  ipcMain.handle('newtab:query', async (e, q) => (isNewtab(e) ? paletteQuery(String(q || '')) : []));
  ipcMain.handle('newtab:suggest', async (e, q) => (isNewtab(e) ? suggestRows(String(q || '')) : []));
  ipcMain.on('newtab:go', (e, r) => {
    if (!isNewtab(e) || !r || typeof r !== 'object') return;
    if (r.type === 'tab') { if (tabs.has(r.value)) activate(r.value); return; }
    const url = r.type === 'search' ? SEARCH[settings.search].url.replace('%s', encodeURIComponent(String(r.value))) : toUrl(String(r.value || ''));
    if (url) e.sender.loadURL(url);
  });

  // Focus page (stratos://focus): what's on, and a short break on the paused site.
  const fromFocus = (e) => /^stratos:\/\/focus(\/|$)/.test(e.sender.getURL());
  ipcMain.handle('focus:info', (e) => {
    if (!fromFocus(e)) return null;
    const f = focusInfo();
    return { focus: f, breaks: settings.focusBreaks };
  });
  ipcMain.on('focus:break', (e, url) => {
    if (!fromFocus(e) || !settings.focusBreaks || typeof url !== 'string') return;
    let host;
    try { const x = new URL(url); if (!/^https?:$/.test(x.protocol)) return; host = x.hostname.toLowerCase(); } catch { return; }
    focusBreak.set(host, Date.now() + 5 * 60000);
    e.sender.loadURL(url);
  });
  ipcMain.on('focus:leave', (e) => {
    if (!fromFocus(e)) return;
    if (e.sender.canGoBack()) e.sender.goBack(); else e.sender.loadURL(NEWTAB);
  });
  // Starting or stopping a focus session: the buddy's timer, Settings or the new tab page.
  ipcMain.on('island:focus', (e, end) => {
    if (!fromIsland(e)) return;
    const v = Number(end) > Date.now() ? Number(end) : 0;
    if (v !== focusUntil) { focusLen = v ? v - Date.now() : 0; focusUntil = v; }
    focusCheck();
  });
  ipcMain.on('settings:focus', (e, m) => { if (fromSettings(e)) startFocus(m); });
  ipcMain.handle('settings:focusState', (e) => (fromSettings(e) ? { until: focusUntil > Date.now() ? focusUntil : 0, now: focusInfo() } : null));
  // PowerSchool import, from setup or Settings › School.
  ipcMain.handle('settings:schoolImport', (e, host) => (fromSettings(e) ? startPowerSchoolImport(host, e.sender) : null));
  ipcMain.handle('settings:pickNewtabBg', (e) => (fromSettings(e) ? pickNewtabBg() : null));
  ipcMain.handle('settings:clearNewtabBg', (e) => (fromSettings(e) ? clearNewtabBg() : null));
  ipcMain.handle('settings:isDefault', (e) => (fromSettings(e) ? isDefaultBrowser() : null));
  ipcMain.handle('settings:makeDefault', (e) => (fromSettings(e) ? makeDefaultBrowser() : null));
  ipcMain.handle('settings:schoologyImport', (e, host) => (fromSettings(e) ? startSchoologyImport(host, e.sender) : null));
  ipcMain.handle('settings:calendars', (e) => (fromSettings(e) ? calendarList() : null));
  ipcMain.handle('settings:calAdd', (e, url, name, kind) => (fromSettings(e) ? calendarAdd(url, name, kind) : null));
  ipcMain.handle('settings:calEdit', (e, id, a) => (fromSettings(e) ? calendarEdit(String(id), a) : null));
  ipcMain.handle('settings:calRefresh', async (e) => { if (!fromSettings(e)) return null; await refreshCalendars(); return calendarList(); });
  ipcMain.on('settings:openCalendar', (e) => { if (fromSettings(e)) openCalendar(); });
  ipcMain.on('settings:openClasses', (e) => { if (fromSettings(e)) openClasses(); });
  // The calendar page: everything between two moments (at most ~6 weeks at a time).
  ipcMain.handle('cal:range', (e, from, to) => {
    if (!/^stratos:\/\/calendar(\/|$)/.test(e.sender.getURL())) return null;
    const a = Number(from); const b = Number(to);
    if (!Number.isFinite(a) || !Number.isFinite(b) || b <= a || b - a > 45 * 86400000) return null;
    const evFeeds = settings.calendars.filter((f) => f.on !== false && f.kind !== 'tasks');
    return { items: calItems(a, b), calendars: [...evFeeds.map((f) => ({ id: f.id, name: f.name, color: f.color })), ...(settings.school && settings.calSchool ? [{ id: 'school', name: 'School', color: '#8B949E' }] : [])], empty: !settings.calendars.some((f) => f.kind !== 'tasks') && !(settings.school && settings.calSchool) };
  });
  const fromCal = (e) => /^stratos:\/\/calendar(\/|$)/.test(e.sender.getURL());
  ipcMain.handle('tasks:list', (e) => (fromCal(e) ? taskList() : null));
  ipcMain.handle('tasks:add', (e, title, due, allDay) => (fromCal(e) ? taskAdd(title, due, allDay) : null));
  ipcMain.handle('tasks:toggle', (e, id) => (fromCal(e) ? taskToggle(id) : null));
  ipcMain.handle('tasks:remove', (e, id) => (fromCal(e) ? taskRemove(id) : null));
  ipcMain.on('tasks:open', (e, url) => { if (fromCal(e) && /^https:\/\//i.test(String(url))) createTab({ url: String(url), index: nextIndex() }); });
  // The Schoology add-on, running on your school's Schoology page (top frame only), and the
  // stratos://schoology page that offers it.
  const fromSc = (e) => {
    if (!addons.installed('schoology') || e.senderFrame?.parent) return null;
    return onSchoology(e.sender.getURL())?.hostname || null;
  };
  const fromGet = (e) => /^stratos:\/\/(classes|schoology)(\/|$)/.test(e.sender.getURL());
  // Asked by the preload on every Schoology page: give it Stratos' look?
  // Your choice: Settings › Calendar › "Stratos' look on Schoology".
  ipcMain.on('sc:wrap', (e) => {
    const on = !!fromSc(e) && settings.scWrap !== false;
    const ws = workspaces.find((w) => w.id === activeWs);
    e.returnValue = { on, css: on ? addons.bundle('schoology')?.css || '' : '', theme: on ? { bg: settings.bg, accent: ws?.color || '#8b7cf6' } : null };
  });
  // Classes you'd rather not see on Schoology's home page.
  ipcMain.handle('classes:hide', (e, id, on) => {
    if (!fromSc(e) || !/^\d{1,15}$/.test(String(id))) return null;
    schoology.hide(String(id), !!on);
    pushClasses();
    return classesState();
  });
  ipcMain.handle('sc:bundle', (e) => (fromSc(e) && settings.scWrap !== false ? addons.bundle('schoology')?.js || null : null));
  ipcMain.handle('classes:state', (e) => (fromSc(e) || fromGet(e) ? classesState() : null));
  // What the add-on saw on Schoology (not from private tabs: those leave nothing behind).
  ipcMain.handle('classes:feed', (e, data) => {
    const host = fromSc(e);
    if (!host) return null;
    if (!wcToTab.get(e.sender.id)?.private && schoology.feed(data, host)) pushClasses();
    return classesState();
  });
  ipcMain.handle('addons:state', (e, name) => (fromGet(e) || fromSettings(e) ? { installed: addons.installed(String(name)), installing: addons.installing(String(name)) } : null));
  ipcMain.handle('addons:install', async (e, name) => {
    if (!fromGet(e) && !fromSettings(e)) return null;
    // Getting it (or "Turn it on" on its page) means you want it: Stratos' look goes on.
    try {
      if (!addons.installed(String(name))) await addons.install(String(name));
      if (name === 'schoology' && !settings.scWrap) { settings.scWrap = true; save(); }
      return { ok: true };
    } catch (err) { dlog('[addons]', err.message); return { error: err.message }; }
  });
  ipcMain.handle('addons:remove', (e, name) => {
    if (!fromSettings(e) && !fromSc(e)) return null;
    const n = String(name);
    addons.remove(n);
    if (n === 'schoology') schoology.clear();
    return { ok: true };
  });
  ipcMain.on('cal:settings', (e) => { if (/^stratos:\/\/calendar(\/|$)/.test(e.sender.getURL())) openSettings('calendar'); });
  ipcMain.handle('settings:schoolGuess', (e) => (fromSettings(e) ? powerSchoolHost('') : null));

  // School schedule (settings page).
  ipcMain.handle('settings:school', (e) => (fromSettings(e) ? schoolInfo() : null));
  ipcMain.handle('settings:schoolEdit', (e, a) => (fromSettings(e) && a && typeof a === 'object' && schoolEdit(a) ? schoolInfo() : null));
  ipcMain.handle('settings:schoolResync', (e) => {
    if (!fromSettings(e)) return null;
    fs.rmSync(SCHOOL_FILE, { force: true });
    schoolCache.key = '';
    seedSchool();
    pushSchool();
    return schoolInfo();
  });

  // Import from other browsers.
  ipcMain.handle('settings:browsers', async (e) => {
    if (!fromSettings(e)) return null;
    const list = importer.detect();
    const icons = {};
    for (const b of new Set(list.map((p) => p.browser))) icons[b] = await importer.icon(b);
    return list.map(({ id, browser, profile }) => ({ id, browser, profile, icon: icons[browser] }));
  });
  ipcMain.handle('settings:appIcon', (e) => {
    if (!fromSettings(e)) return null;
    const img = nativeImage.createFromPath(path.join(SRC, 'assets', 'icon.png'));
    return img.isEmpty() ? null : img.resize({ width: 128, quality: 'best' }).toDataURL();
  });
  ipcMain.handle('settings:import', async (e, id, what) => {
    if (!fromSettings(e) || typeof id !== 'string' || !what) return null;
    try {
      const r = await importFrom(id, { history: !!what.history, bookmarks: !!what.bookmarks, passwords: !!what.passwords });
      return { ok: true, ...r };
    } catch (err) { dlog('[import] failed', err.message); return { ok: false, error: err.message }; }
  });

  // Passwords: the list never includes passwords; reveal/copy are per entry, settings page only.
  const pwList = () => { const why = passwords.unavailableReason(); if (why) return { available: false, reason: why, list: [] }; try { return { available: true, list: passwords.list() }; } catch (err) { return { available: false, reason: err.message, list: [] }; } };
  ipcMain.handle('settings:passwords', (e) => (fromSettings(e) ? pwList() : null));
  ipcMain.handle('settings:passwordReveal', (e, id) => (fromSettings(e) ? passwords.get(id)?.password ?? null : null));
  ipcMain.handle('settings:passwordCopy', (e, id) => { const c = fromSettings(e) && passwords.get(id); if (c) copySecret(c.password, 'Password copied'); return !!c; });
  ipcMain.handle('settings:passwordDelete', (e, id) => { if (fromSettings(e)) passwords.remove(id); return fromSettings(e) ? pwList() : null; });
  ipcMain.handle('settings:passwordsImport', async (e) => {
    if (!fromSettings(e)) return null;
    const r = await dialog.showOpenDialog(win, { title: 'Import passwords (CSV)', filters: [{ name: 'CSV', extensions: ['csv'] }], properties: ['openFile'] });
    if (r.canceled || !r.filePaths[0]) return { ...pwList(), result: null };
    try { return { ...pwList(), result: passwords.importCsv(fs.readFileSync(r.filePaths[0], 'utf8')), ...pwList() }; } catch (err) { return { ...pwList(), error: err.message }; }
  });
  ipcMain.handle('settings:passwordsExport', async (e) => {
    if (!fromSettings(e)) return null;
    const r = await dialog.showSaveDialog(win, { title: 'Export passwords', defaultPath: path.join(app.getPath('downloads'), 'Stratos passwords.csv'), filters: [{ name: 'CSV', extensions: ['csv'] }] });
    if (r.canceled || !r.filePath) return false;
    fs.writeFileSync(r.filePath, passwords.exportCsv(), { mode: 0o600 });
    toast({ type: 'warning', title: 'Passwords exported', description: 'The file isn\'t encrypted: delete it when you\'re done', lock: true });
    return true;
  });

  // From web pages (any frame): a login field was focused, or a login form was sent.
  // The origin always comes from the frame the message came from, never from the page.
  ipcMain.on('pw:focus', (e) => { if (e.senderFrame && tabOf(e.sender)) offerFill(e.senderFrame); });
  ipcMain.on('pw:submitted', (e, username, password) => {
    if (!e.senderFrame || !tabOf(e.sender) || typeof password !== 'string' || password.length > 1000) return;
    offerSave(e.senderFrame, typeof username === 'string' ? username.slice(0, 200) : '', password);
  });
}

// ---------------------------------------------------------------- startup
function createWindow() {
  win = new BaseWindow({
    width: 1440, height: 920, minWidth: 640, minHeight: 420,
    backgroundColor: '#141318', title: 'Stratos', icon: path.join(SRC, 'assets', 'icon.png'),
    // On a Mac the window keeps macOS' own buttons (placed where the sidebar's dots are), so the
    // green one offers full screen, Split View and tiling next to other apps' windows.
    ...(process.platform === 'darwin' ? { titleBarStyle: 'hidden', trafficLightPosition: { x: 20, y: 24 } } : { frame: false }),
  });
  ui = new WebContentsView({
    // Not sandboxed: the preload loads the extension toolbar element. The UI only loads Stratos' own files.
    webPreferences: { preload: preload('ui'), sandbox: false, contextIsolation: true },
  });
  ui.setBackgroundColor('#141318');
  win.contentView.addChildView(ui);
  ui.webContents.loadFile(page('index.html'));
  ui.webContents.on('did-fail-load', (_e, code, desc, url) => dlog('[ui] load failed', { code, desc, url }));
  ui.webContents.on('preload-error', (_e, file, err) => dlog('[ui] preload error', file, err));
  ui.webContents.on('console-message', (e) => { if (e.level === 'error') dlog('[ui] console', e.message, `${e.sourceId}:${e.lineNumber}`); });
  ui.webContents.on('render-process-gone', (_e, d) => {
    dlog('[ui] renderer gone', d);
    if (d.reason !== 'clean-exit' && win && !win.isDestroyed()) ui.webContents.reload();
  });
  ui.webContents.once('did-finish-load', async () => {
    dlog('[ui] loaded', { gpu: app.getGPUFeatureStatus(), bounds: ui.getBounds(), window: win.getContentSize() });
  });
  ui.webContents.on('before-input-event', (e, input) => { if (handleKey(input)) e.preventDefault(); });
  win.on('resize', () => { layout(); if (paletteOpen()) { const { width, height } = win.getContentBounds(); palette.setBounds({ x: 0, y: 0, width, height }); } });
  win.on('blur', () => setOverlay(false));
  win.on('maximize', layout);
  win.on('unmaximize', layout);
  win.on('leave-full-screen', () => { htmlFullscreen = false; layout(); });
  win.on('close', () => { writeState(); quitting = true; stateWritten = true; });
  watchWindowPosition();
  win.on('closed', () => { win = null; app.quit(); });

  restoreState();
  const urlArg = argUrl(process.argv.slice(app.isPackaged ? 1 : 2));
  if (urlArg) createTab({ url: urlArg });
  layout();
}

// A link or a file to open from the command line ("Open with Stratos" on a PDF, say).
function argUrl(argv) {
  for (const a of argv) {
    if (/^(https?:|file:|stratos:)/.test(a)) return a;
    if (a.startsWith('-')) continue;
    try { if (/\.(pdf|html?|svg|txt|png|jpe?g|gif|webp)$/i.test(a) && fs.statSync(a).isFile()) return pathToFileURL(path.resolve(a)).toString(); } catch { /* not a file */ }
  }
  return null;
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', (_, argv) => {
    if (!win) return;
    const url = argUrl(argv.slice(1));
    if (url) createTab({ url });
    win.focus();
  });

  app.whenReady().then(async () => {
    const ses = session.defaultSession;
    // Look like plain Chrome: hide the "Electron" and app tokens that sites fingerprint.
    const ua = ses.getUserAgent().replace(/ (Electron|Stratos|Strata|Drift|stratos|strata|drift-browser)\/\S+/g, '');
    app.userAgentFallback = ua;
    chromeUA = ua;
    ses.setUserAgent(ua);

    const internalPage = (req) => {
      const { hostname } = new URL(req.url);
      if (hostname === 'newtab') return net.fetch(pathToFileURL(page('newtab.html')).toString());
      if (hostname === 'settings') return net.fetch(pathToFileURL(page('settings.html')).toString());
      if (hostname === 'welcome') return net.fetch(pathToFileURL(page('welcome.html')).toString());
      if (hostname === 'features') return net.fetch(pathToFileURL(page('features.html')).toString());
      if (hostname === 'focus') return net.fetch(pathToFileURL(page('focus.html')).toString());
      // Your new tab background picture (Settings › Look & Feel).
      if (hostname === 'newtab-bg') {
        const f = ntBgFile();
        return f ? net.fetch(pathToFileURL(f).toString()) : new Response('Not found', { status: 404 });
      }
      if (hostname === 'calendar') return net.fetch(pathToFileURL(page('calendar.html')).toString());
      // Stratos' look for Schoology is an add-on: this page offers it, then takes you to your
      // school's Schoology.
      if (hostname === 'schoology' || hostname === 'classes') return net.fetch(pathToFileURL(page('schoology-get.html')).toString());
      // the app's own icons (tab favicons for the new tab page and Settings), nothing else
      if (hostname === 'assets') {
        const name = new URL(req.url).pathname.slice(1);
        if (['icon.png', 'gear.svg', 'logo.svg'].includes(name)) return net.fetch(pathToFileURL(path.join(SRC, 'assets', name)).toString());
        if (name === 'wsicons.js') return net.fetch(pathToFileURL(page('wsicons.js')).toString());
      }
      return new Response('Not found', { status: 404 });
    };
    internalPageFn = internalPage;
    protocol.handle('stratos', internalPage);
    protocol.handle('strata', internalPage);
    protocol.handle('drift', internalPage);

    // On a Mac, copy, paste, undo and Quit come from the app menu, so it gets a small one; Stratos'
    // own shortcuts (Cmd+T, Cmd+W, …) are handled before the menu sees them.
    Menu.setApplicationMenu(process.platform === 'darwin' ? Menu.buildFromTemplate([
      { role: 'appMenu', submenu: [{ role: 'about' }, { type: 'separator' }, { role: 'hide' }, { role: 'hideOthers' }, { role: 'unhide' }, { type: 'separator' }, { role: 'quit' }] },
      { role: 'editMenu' },
      { label: 'Window', submenu: [{ role: 'minimize' }, { role: 'zoom' }, { role: 'togglefullscreen' }] },
    ]) : null);
    setupPrivacy(ses);
    setupIpc();
    ses.registerPreloadScript({ id: 'stratos-extension-apis', type: 'frame', filePath: preload('extension-apis') });
    ses.registerPreloadScript({ id: 'stratos-extension-apis-sw', type: 'service-worker', filePath: preload('extension-apis') });
    extensions = new ElectronChromeExtensions({
      session: ses,
      createTab: async (details) => {
        const t = createTab({ url: details.url || NEWTAB, activate: details.active !== false, index: nextIndex() });
        ensureView(t);
        return [t.view.webContents, win];
      },
      selectTab: (wc) => { const t = wcToTab.get(wc.id); if (t) activate(t.id); },
      removeTab: (wc) => { if (quitting || wc.isDestroyed()) return; const t = wcToTab.get(wc.id); if (t) closeTab(t.id); },
      createWindow: async (details) => {
        const url = Array.isArray(details.url) ? details.url[0] : details.url;
        createTab({ url: url || NEWTAB });
        return win;
      },
    });
    setupSidePanels();
    setupClaude();
    ElectronChromeExtensions.handleCRXProtocol(ses);
    try { await installChromeWebStore({ session: ses }); } catch (e) { console.error('[drift] extensions:', e.message); }
    ses.on('extension-loaded', (_, ext) => toast({ type: 'success', title: 'Extension added', description: ext.name }));
    createWindow();
    loadEngine();
    setTimeout(() => addons.refreshAll(dlog), 20000); // add-ons for this version, after an update
    // Just updated: say so once, with what's new.
    const ver = app.getVersion();
    if (settings.lastVersion && settings.lastVersion !== ver) {
      const news = whatsNew(ver);
      setTimeout(() => toast({ type: 'success', title: `Stratos updated to ${ver} 🎉`, description: news[0] || 'See what\'s new in Settings.', duration: 12000, button: { title: 'What\'s new', onClick: () => createTab({ url: 'stratos://settings/#about' }) } }), 3500);
    }
    if (settings.lastVersion !== ver) { settings.lastVersion = ver; save(); }
    // Updates: tell the user once a new version is downloaded and ready.
    let announced = null;
    updater.init((st) => {
      if (st.status === 'manual' && announced !== st.version) {
        announced = st.version;
        toast({ type: 'info', title: `Stratos ${st.version} is out ✨`, description: 'Download it, open it and drag Stratos to Applications to replace this one. Your tabs and settings stay.', duration: 15000, button: { title: 'Download', onClick: () => updater.install() } });
        return;
      }
      if (st.status !== 'ready' || announced === st.version) return;
      announced = st.version;
      toast({ type: 'success', title: `Stratos ${st.version} is ready ✨`, description: 'It installs the next time you close Stratos, or restart now.', duration: 15000, button: { title: 'Restart', onClick: () => updater.install() } });
    });
    if (settings.islandBuddy) setTimeout(() => ensureIsland(), 300); // the buddy is always there
    if (settings.calendars.length) setTimeout(() => refreshCalendars(), 4000);
  });

  app.on('before-quit', writeState);
  app.on('window-all-closed', () => app.quit());
}
