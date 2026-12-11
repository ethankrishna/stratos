'use strict';
// Import history and bookmarks from other browsers installed on this computer.
// Chromium browsers keep bookmarks as JSON and history in SQLite; Firefox-based browsers
// (Firefox, Zen, Floorp, LibreWolf) keep both in places.sqlite. The databases are locked
// while the browser runs, so they're copied to a temp file first. Saved passwords are
// decrypted the way each browser does it (see "passwords" below) and only ever handed to
// Stratos' own keyring-locked vault.
const fs = require('fs');
const crypto = require('crypto');
const { execFile } = require('child_process');
const os = require('os');
const path = require('path');
const url = require('url');

const HOME = os.homedir();
const LOCAL = process.env.LOCALAPPDATA || path.join(HOME, 'AppData', 'Local');
const ROAMING = process.env.APPDATA || path.join(HOME, 'AppData', 'Roaming');

const CHROMIUM = process.platform === 'win32' ? [
  ['Brave', path.join(LOCAL, 'BraveSoftware', 'Brave-Browser', 'User Data')],
  ['Chrome', path.join(LOCAL, 'Google', 'Chrome', 'User Data')],
  ['Edge', path.join(LOCAL, 'Microsoft', 'Edge', 'User Data')],
  ['Vivaldi', path.join(LOCAL, 'Vivaldi', 'User Data')],
  ['Opera', path.join(ROAMING, 'Opera Software', 'Opera Stable')],
  ['Chromium', path.join(LOCAL, 'Chromium', 'User Data')],
] : process.platform === 'darwin' ? [
  ['Brave', path.join(HOME, 'Library/Application Support/BraveSoftware/Brave-Browser')],
  ['Chrome', path.join(HOME, 'Library/Application Support/Google/Chrome')],
  ['Edge', path.join(HOME, 'Library/Application Support/Microsoft Edge')],
  ['Arc', path.join(HOME, 'Library/Application Support/Arc/User Data')],
  ['Vivaldi', path.join(HOME, 'Library/Application Support/Vivaldi')],
] : [
  ['Brave', path.join(HOME, '.config/BraveSoftware/Brave-Browser')],
  ['Brave', path.join(HOME, '.var/app/com.brave.Browser/config/BraveSoftware/Brave-Browser')],
  ['Chrome', path.join(HOME, '.config/google-chrome')],
  ['Chrome', path.join(HOME, '.var/app/com.google.Chrome/config/google-chrome')],
  ['Chromium', path.join(HOME, '.config/chromium')],
  ['Chromium', path.join(HOME, '.var/app/org.chromium.Chromium/config/chromium')],
  ['Edge', path.join(HOME, '.config/microsoft-edge')],
  ['Vivaldi', path.join(HOME, '.config/vivaldi')],
  ['Opera', path.join(HOME, '.config/opera')],
];

const FIREFOX = process.platform === 'win32' ? [
  ['Firefox', path.join(ROAMING, 'Mozilla', 'Firefox')],
  ['Zen', path.join(ROAMING, 'zen')],
  ['Floorp', path.join(ROAMING, 'Floorp')],
  ['LibreWolf', path.join(ROAMING, 'librewolf')],
] : process.platform === 'darwin' ? [
  ['Firefox', path.join(HOME, 'Library/Application Support/Firefox')],
  ['Zen', path.join(HOME, 'Library/Application Support/zen')],
] : [
  ['Firefox', path.join(HOME, '.mozilla/firefox')],
  ['Firefox', path.join(HOME, '.var/app/org.mozilla.firefox/.mozilla/firefox')],
  ['Zen', path.join(HOME, '.zen')],
  ['Zen', path.join(HOME, '.var/app/app.zen_browser.zen/.zen')],
  ['Floorp', path.join(HOME, '.floorp')],
  ['LibreWolf', path.join(HOME, '.librewolf')],
];

const exists = (p) => { try { fs.accessSync(p); return true; } catch { return false; } };

function chromiumProfiles(name, root) {
  const out = [];
  let names = {};
  try { names = JSON.parse(fs.readFileSync(path.join(root, 'Local State'), 'utf8')).profile?.info_cache || {}; } catch { /* no Local State */ }
  let dirs = [];
  try { dirs = fs.readdirSync(root); } catch { return out; }
  for (const d of dirs) {
    if (!(d === 'Default' || /^Profile \d+$/.test(d) || root.includes('Opera'))) continue;
    const dir = root.includes('Opera') && d !== 'Default' ? root : path.join(root, d);
    if (!exists(path.join(dir, 'History')) && !exists(path.join(dir, 'Bookmarks'))) continue;
    out.push({ id: `chromium:${dir}`, kind: 'chromium', browser: name, profile: names[d]?.name || d, dir });
    if (root.includes('Opera')) break;
  }
  return out;
}

function firefoxProfiles(name, root) {
  const out = [];
  const seen = new Set();
  const add = (dir, label) => {
    if (seen.has(dir) || !exists(path.join(dir, 'places.sqlite'))) return;
    seen.add(dir);
    out.push({ id: `firefox:${dir}`, kind: 'firefox', browser: name, profile: label, dir });
  };
  try {
    const ini = fs.readFileSync(path.join(root, 'profiles.ini'), 'utf8');
    for (const block of ini.split(/\n(?=\[)/)) {
      const get = (k) => (block.match(new RegExp(`^${k}=(.*)$`, 'm')) || [])[1]?.trim();
      const p = get('Path');
      if (!p) continue;
      add(get('IsRelative') === '0' ? p : path.join(root, p), get('Name') || p);
    }
  } catch { /* no profiles.ini */ }
  for (const base of [root, path.join(root, 'Profiles')]) {
    try { for (const d of fs.readdirSync(base)) add(path.join(base, d), d); } catch { /* none */ }
  }
  return out;
}

// Ember (an Electron browser): one folder per Ember account, each with a profile.json
// holding its bookmarks ({ bar, other } trees) and history ([{ url, title, time }]).
const EMBER = process.platform === 'win32' ? path.join(ROAMING, 'Ember')
  : process.platform === 'darwin' ? path.join(HOME, 'Library', 'Application Support', 'Ember')
    : path.join(process.env.XDG_CONFIG_HOME || path.join(HOME, '.config'), 'Ember');
function emberProfiles(root) {
  const out = [];
  let names = {};
  try { for (const a of JSON.parse(fs.readFileSync(path.join(root, 'accounts.json'), 'utf8')).accounts || []) names[a.id] = a.name || a.username; } catch { names = {}; }
  let dirs = [];
  try { dirs = fs.readdirSync(path.join(root, 'accounts')); } catch { return out; }
  for (const d of dirs) {
    const dir = path.join(root, 'accounts', d);
    if (!exists(path.join(dir, 'profile.json'))) continue;
    out.push({ id: `ember:${dir}`, kind: 'ember', browser: 'Ember', profile: names[d] || d, dir });
  }
  return out;
}
function emberData(p) {
  try { return JSON.parse(fs.readFileSync(path.join(p.dir, 'profile.json'), 'utf8')) || {}; } catch { return {}; }
}

// Every browser profile on this computer that has something to import.
function detect() {
  const out = [];
  for (const [n, r] of CHROMIUM) if (exists(r)) out.push(...chromiumProfiles(n, r));
  for (const [n, r] of FIREFOX) if (exists(r)) out.push(...firefoxProfiles(n, r));
  if (exists(EMBER)) out.push(...emberProfiles(EMBER));
  return out;
}

// Open a (possibly locked) SQLite database read-only. The browser may be running and
// holding it: first try a copy (with its journal files); if the copy is refused (Windows
// locks the files of a running Chromium browser), open it in place in SQLite's "immutable"
// mode, which reads without taking any locks.
function withDb(file, fn) {
  const { DatabaseSync } = require('node:sqlite');
  const tmp = path.join(os.tmpdir(), `drift-import-${process.pid}-${Date.now()}.sqlite`);
  const extras = ['-wal', '-shm', '-journal'];
  let db = null;
  try {
    fs.copyFileSync(file, tmp);
    for (const ext of extras) if (exists(file + ext)) fs.copyFileSync(file + ext, tmp + ext);
    db = new DatabaseSync(tmp);
    db.prepare('SELECT 1 FROM sqlite_master LIMIT 1').get();
  } catch {
    try { db?.close(); } catch { /* not open */ }
    db = null;
  }
  try {
    if (!db) {
      try {
        db = new DatabaseSync(`${url.pathToFileURL(file).href}?immutable=1`, { readOnly: true });
      } catch (e) {
        const err = new Error('locked');
        err.cause = e;
        throw err;
      }
    }
    return fn(db);
  } finally {
    try { db?.close(); } catch { /* already closed */ }
    for (const f of [tmp, ...extras.map((x) => tmp + x)]) fs.rmSync(f, { force: true });
  }
}

const web = (u) => typeof u === 'string' && /^https?:\/\//.test(u);

function history(p, limit = 5000) {
  if (p.kind === 'ember') {
    const h = Array.isArray(emberData(p).history) ? emberData(p).history : [];
    return h.filter((r) => r && web(r.url) && Number.isFinite(r.time)).sort((x, y) => y.time - x.time).slice(0, limit)
      .map((r) => ({ url: r.url, title: r.title || r.url, time: r.time }));
  }
  if (p.kind === 'chromium') {
    const f = path.join(p.dir, 'History');
    if (!exists(f)) return [];
    // last_visit_time: microseconds since 1601-01-01 (converted to ms since 1970 in SQL: too big for a JS number).
    return withDb(f, (db) => db.prepare('SELECT url, title, last_visit_time / 1000 - 11644473600000 AS t FROM urls WHERE hidden = 0 ORDER BY last_visit_time DESC LIMIT ?').all(limit))
      .filter((r) => web(r.url)).map((r) => ({ url: r.url, title: r.title || r.url, time: Number(r.t) }));
  }
  const f = path.join(p.dir, 'places.sqlite');
  // last_visit_date: microseconds since 1970.
  return withDb(f, (db) => db.prepare('SELECT url, title, last_visit_date / 1000 AS t FROM moz_places WHERE last_visit_date IS NOT NULL AND hidden = 0 ORDER BY last_visit_date DESC LIMIT ?').all(limit))
    .filter((r) => web(r.url)).map((r) => ({ url: r.url, title: r.title || r.url, time: Number(r.t) }));
}

// [{ url, title, bar }] — bar: on the bookmarks toolbar.
function bookmarks(p) {
  const out = [];
  if (p.kind === 'ember') {
    const data = emberData(p);
    const bm = data.bookmarks || {};
    // Ember's bar items often have no title: use the page's title from Ember's history.
    const titles = new Map();
    for (const h of Array.isArray(data.history) ? data.history : []) if (h?.url && h.title && h.title !== h.url) titles.set(h.url, h.title);
    const walk = (nodes, bar, folder) => {
      for (const n of Array.isArray(nodes) ? nodes : []) {
        if (!n) continue;
        if (Array.isArray(n.children)) walk(n.children, bar, n.title || folder);
        else if (web(n.url)) out.push({ url: n.url, title: n.title || titles.get(n.url) || '', bar, folder });
      }
    };
    walk(bm.bar, true, '');
    walk(bm.other, false, '');
    return out;
  }
  if (p.kind === 'chromium') {
    const f = path.join(p.dir, 'Bookmarks');
    if (!exists(f)) return out;
    const roots = JSON.parse(fs.readFileSync(f, 'utf8')).roots || {};
    const walk = (node, bar, folder) => {
      if (!node) return;
      if (node.type === 'url' && web(node.url)) out.push({ url: node.url, title: node.name || node.url, bar, folder });
      for (const c of node.children || []) walk(c, bar, node.type === 'folder' && node.name ? node.name : folder);
    };
    walk(roots.bookmark_bar, true, '');
    walk(roots.other, false, '');
    walk(roots.synced, false, '');
    return out;
  }
  const f = path.join(p.dir, 'places.sqlite');
  return withDb(f, (db) => {
    const toolbar = db.prepare("SELECT id FROM moz_bookmarks WHERE guid = 'toolbar_____'").get()?.id;
    const rows = db.prepare('SELECT b.parent AS parent, b.title AS btitle, p.url AS url, p.title AS ptitle FROM moz_bookmarks b JOIN moz_places p ON p.id = b.fk WHERE b.type = 1').all();
    return rows.filter((r) => web(r.url)).map((r) => ({ url: r.url, title: r.btitle || r.ptitle || r.url, bar: r.parent === toolbar, folder: '' }));
  });
}

// ---------------------------------------------------------------- passwords
// Returns [{ url, username, password }]. Throws an Error with a message for the user when the
// browser's passwords can't be opened (a Primary Password, a locked keyring, Chrome's
// app-bound encryption on Windows), always pointing at the CSV export as the way out.
const run = (cmd, args, opts = {}) => new Promise((resolve) => {
  execFile(cmd, args, { timeout: 20000, windowsHide: true, maxBuffer: 1 << 20, ...opts }, (err, out) => resolve(err ? null : String(out)));
});
const csvHint = (b) => `Export them from ${b} (Settings › Passwords › Export) and use Import CSV under Settings › Passwords.`;

// Chromium on Linux: AES-128-CBC with a key made from a password in the system keyring
// ("Brave Safe Storage", ...) for "v11" values, or from the fixed word "peanuts" for "v10".
const SAFE_STORAGE = {
  Chrome: ['chrome', 'Chrome'], Chromium: ['chromium', 'Chromium'], Brave: ['brave', 'Brave'],
  Edge: ['microsoft-edge', 'Microsoft Edge'], Vivaldi: ['vivaldi', 'Vivaldi'], Opera: ['opera', 'Opera'],
};
async function linuxKeys(browser) {
  const [app, label] = SAFE_STORAGE[browser] || [browser.toLowerCase(), browser];
  const secrets = [];
  const s = await run('secret-tool', ['lookup', 'application', app]);
  if (s) secrets.push(s.replace(/\n$/, ''));
  if (!secrets.length) {
    const k = await run('kwallet-query', ['-r', `${label} Safe Storage`, '-f', `${label} Keys`, 'kdewallet']);
    if (k && !/^Failed|not found/i.test(k)) secrets.push(k.replace(/\n$/, ''));
  }
  const key = (pw) => crypto.pbkdf2Sync(pw, 'saltysalt', 1, 16, 'sha1');
  return { v11: [...secrets.map(key), key('')], v10: [key('peanuts')] };
}
function cbc16(keys, data) {
  for (const k of keys) {
    try {
      const d = crypto.createDecipheriv('aes-128-cbc', k, Buffer.alloc(16, 0x20));
      const out = Buffer.concat([d.update(data), d.final()]).toString('utf8');
      if (!out.includes('�')) return out;
    } catch { /* wrong key: bad padding */ }
  }
  return null;
}

// Chromium on Windows: AES-256-GCM with a key in "Local State" that's locked with DPAPI
// (unlocked through PowerShell, which can call DPAPI for the signed-in user).
async function windowsKey(root) {
  const b64 = JSON.parse(fs.readFileSync(path.join(root, 'Local State'), 'utf8')).os_crypt?.encrypted_key;
  if (!b64 || !/^[A-Za-z0-9+/=]+$/.test(b64)) return null;
  const blob = Buffer.from(b64, 'base64').subarray(5).toString('base64'); // drop "DPAPI"
  const ps = 'Add-Type -AssemblyName System.Security; [Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Unprotect([Convert]::FromBase64String([Console]::In.ReadLine()), $null, \'CurrentUser\'))';
  const out = await new Promise((resolve) => {
    const c = execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { timeout: 20000, windowsHide: true }, (err, so) => resolve(err ? null : String(so).trim()));
    c.stdin.end(`${blob}\n`);
  });
  return out ? Buffer.from(out, 'base64') : null;
}
function gcm(key, data) {
  try {
    const d = crypto.createDecipheriv('aes-256-gcm', key, data.subarray(3, 15));
    d.setAuthTag(data.subarray(data.length - 16));
    return Buffer.concat([d.update(data.subarray(15, data.length - 16)), d.final()]).toString('utf8');
  } catch { return null; }
}

async function chromiumPasswords(p) {
  const files = ['Login Data', 'Login Data For Account'].map((f) => path.join(p.dir, f)).filter(exists);
  if (!files.length) return [];
  const rows = [];
  for (const f of files) {
    rows.push(...withDb(f, (db) => db.prepare('SELECT origin_url AS url, username_value AS username, password_value AS pw FROM logins WHERE blacklisted_by_user = 0').all()));
  }
  if (!rows.length) return [];
  let decrypt;
  if (process.platform === 'win32') {
    const root = p.dir.includes('Opera') ? p.dir : path.dirname(p.dir);
    const key = await windowsKey(root).catch(() => null);
    if (!key) throw new Error(`Windows wouldn't unlock ${p.browser}'s passwords. ${csvHint(p.browser)}`);
    decrypt = (b) => (/^v1[01]/.test(b.subarray(0, 3).toString()) ? gcm(key, b) : null);
  } else if (process.platform === 'linux') {
    const keys = await linuxKeys(p.browser);
    decrypt = (b) => {
      const v = b.subarray(0, 3).toString();
      return v === 'v11' ? cbc16(keys.v11, b.subarray(3)) : v === 'v10' ? cbc16(keys.v10, b.subarray(3)) : null;
    };
  } else {
    throw new Error(`Reading ${p.browser}'s passwords isn't supported on this system yet. ${csvHint(p.browser)}`);
  }
  const out = [];
  let locked = 0;
  for (const r of rows) {
    const b = Buffer.from(r.pw || []);
    if (!b.length) continue;
    const pw = decrypt(b);
    if (pw == null) { locked++; continue; }
    out.push({ url: r.url, username: r.username || '', password: pw });
  }
  if (!out.length && locked) {
    const v20 = rows.some((r) => Buffer.from(r.pw || []).subarray(0, 3).toString() === 'v20');
    throw new Error(v20
      ? `${p.browser} locks its saved passwords so only ${p.browser} can read them. ${csvHint(p.browser)}`
      : `${p.browser}'s passwords couldn't be unlocked (is your keyring unlocked?). ${csvHint(p.browser)}`);
  }
  return out;
}

// Firefox, Zen and friends: logins.json, with the key in key4.db (NSS). Values are DER:
// a key id, the cipher (3DES or AES-256-CBC) with its IV, and the ciphertext.
function der(buf, pos = 0) {
  let len = buf[pos + 1];
  let off = pos + 2;
  if (len & 0x80) { const n = len & 0x7f; len = 0; for (let i = 0; i < n; i++) len = len * 256 + buf[off + i]; off += n; }
  const node = { tag: buf[pos], end: off + len, body: buf.subarray(off, off + len) };
  if (node.tag === 0x30) { node.kids = []; for (let q = off; q < node.end;) { const k = der(buf, q); node.kids.push(k); q = k.end; } }
  return node;
}
function oid(n) {
  const b = n.body;
  const parts = [Math.floor(b[0] / 40), b[0] % 40];
  let v = 0;
  for (let i = 1; i < b.length; i++) { v = v * 128 + (b[i] & 0x7f); if (!(b[i] & 0x80)) { parts.push(v); v = 0; } }
  return parts.join('.');
}
const int = (n) => n.body.reduce((a, x) => a * 256 + x, 0);
const sha1 = (...b) => crypto.createHash('sha1').update(Buffer.concat(b)).digest();
const hmac = (k, ...b) => crypto.createHmac('sha1', k).update(Buffer.concat(b)).digest();
function decipher(alg, key, iv, data) {
  const d = crypto.createDecipheriv(alg, key, iv);
  return Buffer.concat([d.update(data), d.final()]);
}
// A password-based blob from key4.db, unlocked with an empty Primary Password.
function nssPbe(blob, globalSalt) {
  const top = der(blob);
  const alg = top.kids[0];
  const data = top.kids[1].body;
  const id = oid(alg.kids[0]);
  if (id === '1.2.840.113549.1.5.13') { // PBES2: PBKDF2-SHA256 + AES-256-CBC
    const kp = alg.kids[1].kids[0].kids[1];
    const salt = kp.kids[0].body;
    const iter = int(kp.kids[1]);
    const len = kp.kids[2]?.tag === 0x02 ? int(kp.kids[2]) : 32;
    const iv = alg.kids[1].kids[1].kids[1].body;
    const key = crypto.pbkdf2Sync(sha1(globalSalt), salt, iter, len, 'sha256');
    return decipher('aes-256-cbc', key, iv.length === 14 ? Buffer.concat([Buffer.from([4, 14]), iv]) : iv, data);
  }
  if (id === '1.2.840.113549.1.12.5.1.3') { // PKCS#12 SHA-1 + 3DES (older profiles)
    const salt = alg.kids[1].kids[0].body;
    const hp = sha1(globalSalt);
    const pes = Buffer.concat([salt, Buffer.alloc(Math.max(0, 20 - salt.length))]);
    const chp = sha1(hp, salt);
    const k = Buffer.concat([hmac(chp, pes, salt), hmac(chp, hmac(chp, pes), salt)]);
    return decipher('des-ede3-cbc', k.subarray(0, 24), k.subarray(k.length - 8), data);
  }
  throw new Error(`unknown cipher ${id}`);
}

async function firefoxPasswords(p) {
  const lf = path.join(p.dir, 'logins.json');
  const kf = path.join(p.dir, 'key4.db');
  if (!exists(lf)) return [];
  const logins = (JSON.parse(fs.readFileSync(lf, 'utf8')).logins || []);
  if (!logins.length) return [];
  if (!exists(kf)) throw new Error(`${p.browser}'s password key wasn't found. ${csvHint(p.browser)}`);
  const keys = withDb(kf, (db) => {
    const meta = db.prepare("SELECT item1, item2 FROM metaData WHERE id = 'password'").get();
    const salt = Buffer.from(meta.item1);
    let check = '';
    try { check = nssPbe(Buffer.from(meta.item2), salt).toString('latin1'); } catch { /* wrong password */ }
    if (!check.startsWith('password-check')) return null;
    return db.prepare('SELECT a11 FROM nssPrivate').all().map((r) => { try { return nssPbe(Buffer.from(r.a11), salt); } catch { return null; } }).filter(Boolean);
  });
  if (!keys) throw new Error(`${p.browser} has a Primary Password, so Stratos can't read its passwords. ${csvHint(p.browser)}`);
  const open = (b64) => {
    const n = der(Buffer.from(b64, 'base64'));
    const id = oid(n.kids[1].kids[0]);
    const iv = n.kids[1].kids[1].body;
    const alg = id === '1.2.840.113549.3.7' ? ['des-ede3-cbc', 24] : id === '2.16.840.1.101.3.4.1.42' ? ['aes-256-cbc', 32] : null;
    if (!alg) return null;
    for (const k of keys) {
      if (k.length < alg[1]) continue;
      try { return decipher(alg[0], k.subarray(0, alg[1]), iv, n.kids[2].body).toString('utf8'); } catch { /* next key */ }
    }
    return null;
  };
  const out = [];
  for (const l of logins) {
    const password = open(l.encryptedPassword);
    if (password == null) continue;
    out.push({ url: l.hostname, username: open(l.encryptedUsername) || '', password });
  }
  if (!out.length) throw new Error(`${p.browser}'s passwords couldn't be unlocked. ${csvHint(p.browser)}`);
  return out;
}

async function passwords(p) {
  if (p.kind === 'ember') {
    // Ember keeps them locked with its own key in the system keychain; Stratos can't open that.
    if (!exists(path.join(p.dir, 'passwords.json'))) return [];
    throw new Error(`Ember's passwords are locked to Ember. ${csvHint('Ember')}`);
  }
  return p.kind === 'chromium' ? chromiumPasswords(p) : firefoxPasswords(p);
}

// ---------------------------------------------------------------- browser logos
// The browser's own icon, read from where it's installed (nothing is bundled with Stratos):
// the icon theme on Linux, the tile logo or the .exe icon on Windows. A data: URL, or null.
const LINUX_ICONS = {
  Brave: ['brave-browser', 'brave-desktop', 'com.brave.Browser', 'brave'],
  Chrome: ['google-chrome', 'com.google.Chrome', 'chrome'],
  Chromium: ['chromium', 'org.chromium.Chromium', 'chromium-browser'],
  Edge: ['microsoft-edge', 'com.microsoft.Edge'],
  Vivaldi: ['vivaldi', 'com.vivaldi.Vivaldi'],
  Opera: ['opera', 'com.opera.Opera'],
  Firefox: ['firefox', 'org.mozilla.firefox'],
  Zen: ['zen-browser', 'app.zen_browser.zen', 'zen'],
  Floorp: ['floorp', 'one.ablaze.floorp'],
  LibreWolf: ['librewolf', 'io.gitlab.librewolf-community'],
};
const WIN_APPS = {
  Brave: ['BraveSoftware\\Brave-Browser\\Application', 'brave'],
  Chrome: ['Google\\Chrome\\Application', 'chrome'],
  Chromium: ['Chromium\\Application', 'chrome'],
  Edge: ['Microsoft\\Edge\\Application', 'msedge'],
  Vivaldi: ['Vivaldi\\Application', 'vivaldi'],
  Opera: ['Programs\\Opera', 'opera'],
  Firefox: ['Mozilla Firefox', 'firefox'],
  Zen: ['Zen Browser', 'zen'],
  Floorp: ['Ablaze Floorp', 'floorp'],
  LibreWolf: ['LibreWolf', 'librewolf'],
};
const iconCache = new Map();
const dataUrl = (f) => `data:${f.endsWith('.svg') ? 'image/svg+xml' : 'image/png'};base64,${fs.readFileSync(f).toString('base64')}`;

function linuxIcon(browser) {
  const names = [...(LINUX_ICONS[browser] || [browser.toLowerCase()])];
  const data = [path.join(HOME, '.local/share'), '/usr/local/share', '/usr/share', '/var/lib/flatpak/exports/share', path.join(HOME, '.local/share/flatpak/exports/share')];
  // the Icon= of the browser's .desktop file comes first (an absolute path or a theme name)
  for (const d of data) {
    for (const n of names.slice()) {
      try {
        const icon = (fs.readFileSync(path.join(d, 'applications', `${n}.desktop`), 'utf8').match(/^Icon=(.+)$/m) || [])[1]?.trim();
        if (icon && path.isAbsolute(icon) && exists(icon)) return dataUrl(icon);
        if (icon && !names.includes(icon)) names.unshift(icon);
      } catch { /* not installed this way */ }
    }
  }
  const sizes = ['256x256', '512x512', '192x192', '128x128', '96x96', '64x64', '48x48', 'scalable'];
  const themes = ['hicolor'];
  for (const d of data) { try { for (const t of fs.readdirSync(path.join(d, 'icons'))) if (!themes.includes(t)) themes.push(t); } catch { /* none */ } }
  for (const n of names) {
    for (const t of themes) {
      for (const d of data) {
        for (const s of sizes) {
          for (const f of [path.join(d, 'icons', t, s, 'apps', `${n}.png`), path.join(d, 'icons', t, s, 'apps', `${n}.svg`), path.join(d, 'icons', t, 'apps', s, `${n}.svg`)]) {
            if (exists(f)) return dataUrl(f);
          }
        }
      }
    }
    for (const f of [`/usr/share/pixmaps/${n}.png`, `/usr/share/pixmaps/${n}.svg`]) if (exists(f)) return dataUrl(f);
  }
  return null;
}

async function windowsIcon(browser) {
  const [rel, exe] = WIN_APPS[browser] || [];
  if (!rel) return null;
  const bases = [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], LOCAL].filter(Boolean);
  for (const b of bases) {
    const dir = path.join(b, rel);
    if (!exists(path.join(dir, `${exe}.exe`))) continue;
    // Start-menu tile logo (150x150), named in <exe>.VisualElementsManifest.xml
    try {
      const xml = fs.readFileSync(path.join(dir, `${exe}.VisualElementsManifest.xml`), 'utf8');
      const rel150 = (xml.match(/Square150x150Logo\s*=\s*['"]([^'"]+)['"]/) || [])[1];
      const f = rel150 && path.join(dir, rel150);
      if (f && exists(f)) return dataUrl(f);
    } catch { /* no tile */ }
    try {
      const { app } = require('electron');
      const img = await app.getFileIcon(path.join(dir, `${exe}.exe`), { size: 'large' });
      if (!img.isEmpty()) return img.toDataURL();
    } catch { /* no icon */ }
  }
  return null;
}

async function icon(browser) {
  if (iconCache.has(browser)) return iconCache.get(browser);
  let url = null;
  try {
    url = process.platform === 'linux' ? linuxIcon(browser) : process.platform === 'win32' ? await windowsIcon(browser) : null;
    if (url && url.length > 600000) url = null; // something odd: keep the IPC small
  } catch { url = null; }
  iconCache.set(browser, url);
  return url;
}

module.exports = { detect, history, bookmarks, passwords, icon };
