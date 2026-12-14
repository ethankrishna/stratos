'use strict';
// Updates from GitHub Releases (electron-updater). Stratos checks a little after it starts and
// every few hours, downloads a new version in the background, and installs it the next time
// it's closed (or right away from the "Restart" button). Works for the Windows installer
// (NSIS) and the Linux AppImage. On a Mac, Stratos isn't signed by an Apple developer account,
// so it can't replace itself: it checks the same releases and offers the new download instead.
// Other builds (portable, unpacked dir, `npm start`) are told they can't update themselves.
// The Microsoft Store copy is updated by the Store, so it doesn't check at all.
const { app, net, shell } = require('electron');

const REPO = 'ethankrishna/stratos';
const MAC_DMG = 'Stratos-mac.dmg';

let updater = null;
let state = { status: 'idle', version: null, progress: 0, error: null, checked: 0 };
let notify = () => {};
let timer = null;

// Whether this copy of Stratos can replace itself.
function supported() {
  if (process.env.STRATOS_UPDATE_URL) return true; // local test server
  if (!app.isPackaged) return false;
  if (process.platform === 'win32') return !process.env.PORTABLE_EXECUTABLE_DIR;
  if (process.platform === 'linux') return !!process.env.APPIMAGE;
  return false;
}

function set(patch) {
  state = { ...state, ...patch };
  notify(state);
}

// Mac: is there a newer release? (Compared as numbers: 1.10.0 is newer than 1.9.2.)
const newer = (a, b) => { const x = a.split('.').map(Number); const y = b.split('.').map(Number); for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0); return false; };
let macUrl = null;
async function checkMac() {
  if (['checking'].includes(state.status)) return;
  set({ status: 'checking', error: null });
  try {
    const r = await net.fetch(`https://api.github.com/repos/${REPO}/releases/latest`, { headers: { Accept: 'application/vnd.github+json' } });
    if (!r.ok) throw new Error(`GitHub said ${r.status}`);
    const rel = await r.json();
    const v = String(rel.tag_name || '').replace(/^v/, '');
    const dmg = (rel.assets || []).find((a) => a.name === MAC_DMG);
    if (/^\d+\.\d+\.\d+$/.test(v) && newer(v, app.getVersion()) && dmg) {
      macUrl = `https://github.com/${REPO}/releases/download/v${v}/${MAC_DMG}`;
      set({ status: 'manual', version: v, checked: Date.now() });
    } else set({ status: 'latest', checked: Date.now() });
  } catch (e) { set({ status: 'error', error: String(e?.message || e).slice(0, 200) }); }
}
const macMode = () => process.platform === 'darwin' && app.isPackaged && !process.env.STRATOS_UPDATE_URL;

function init(onChange) {
  notify = onChange || notify;
  if (process.windowsStore) { set({ status: 'store' }); return; }
  if (macMode()) {
    setTimeout(checkMac, 15000);
    timer = setInterval(checkMac, 4 * 3600 * 1000);
    return;
  }
  if (!supported()) { set({ status: 'unsupported' }); return; }
  ({ autoUpdater: updater } = require('electron-updater'));
  updater.autoDownload = true;
  updater.autoInstallOnAppQuit = true;
  updater.allowDowngrade = false;
  updater.logger = null;
  if (process.env.STRATOS_UPDATE_URL) {
    updater.forceDevUpdateConfig = true;
    updater.setFeedURL({ provider: 'generic', url: process.env.STRATOS_UPDATE_URL });
  }
  updater.on('checking-for-update', () => set({ status: 'checking', error: null }));
  updater.on('update-not-available', () => set({ status: 'latest', checked: Date.now() }));
  updater.on('update-available', (i) => set({ status: 'downloading', version: i.version, progress: 0, checked: Date.now() }));
  updater.on('download-progress', (p) => set({ status: 'downloading', progress: Math.round(p.percent || 0) }));
  updater.on('update-downloaded', (i) => set({ status: 'ready', version: i.version, progress: 100 }));
  updater.on('error', (e) => set({ status: 'error', error: String(e?.message || e).split('\n')[0].slice(0, 200) }));
  setTimeout(check, 15000);
  timer = setInterval(check, 4 * 3600 * 1000);
}

function check() {
  if (process.windowsStore) return;
  if (macMode()) { checkMac(); return; }
  if (!updater || ['checking', 'downloading', 'ready'].includes(state.status)) return;
  updater.checkForUpdates().catch(() => { /* reported through 'error' */ });
}

// Close Stratos, install the downloaded version and open it again.
function install() {
  // Mac: the new version's download (open it and drag Stratos to Applications).
  if (state.status === 'manual' && macUrl) { shell.openExternal(macUrl); return true; }
  if (!updater || state.status !== 'ready') return false;
  if (timer) clearInterval(timer);
  setImmediate(() => updater.quitAndInstall(true, true));
  return true;
}

module.exports = { init, check, install, supported, get state() { return state; } };
