// Optional parts of Stratos that are only downloaded when you want them (the Schoology add-on,
// which gives your school's Schoology pages Stratos' look).
// Each release has <name>.addon.json next to the installers: { name, version, files: { file: text } }.
// The app is built knowing each add-on's SHA-256 (addon-hashes.json, written by
// build/pack-addons.js), so a download is only installed if it's exactly what was released.
// Running from source (npm start), add-ons come straight from the repo's addons/ folder.
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { app, net } = require('electron');

let HASHES = {};
try { HASHES = require('./addon-hashes.json'); } catch { /* from source: no hashes */ }
const REPO = 'ethankrishna/stratos';
const KNOWN = ['schoology'];
const FILE_RE = /^[a-z0-9_-]+\.(html|js|css|svg)$/;
let root = null;
const busy = new Map();

function init(userDir) { root = path.join(userDir, 'addons'); }
const dirOf = (name) => path.join(root, name);
const srcDir = (name) => path.join(__dirname, '..', '..', 'addons', name);
const fromSource = () => !app.isPackaged;
function manifest(name) {
  try { return JSON.parse(fs.readFileSync(path.join(dirOf(name), 'manifest.json'), 'utf8')); } catch { return null; }
}
const installed = (name) => !!manifest(name);
const installing = (name) => busy.has(name);

// The add-on as released, checked against the hash this build knows.
async function download(name) {
  const want = HASHES[name];
  if (!want) throw new Error('This build of Stratos can\'t download add-ons');
  const url = `https://github.com/${REPO}/releases/download/v${app.getVersion()}/${name}.addon.json`;
  const r = await net.fetch(url, { cache: 'no-store' });
  if (!r.ok) throw new Error(`Download failed (${r.status})`);
  const buf = Buffer.from(await r.arrayBuffer());
  if (buf.length > 5 * 1024 * 1024) throw new Error('Download too big');
  const got = crypto.createHash('sha256').update(buf).digest('hex');
  if (got !== want) throw new Error('The download didn\'t match this version of Stratos');
  return { pack: JSON.parse(buf.toString('utf8')), sha: got };
}
function readSource(name) {
  const files = {};
  for (const f of fs.readdirSync(srcDir(name)).sort()) if (FILE_RE.test(f)) files[f] = fs.readFileSync(path.join(srcDir(name), f), 'utf8');
  return { pack: { name, version: app.getVersion(), files }, sha: 'source' };
}

async function install(name) {
  if (!KNOWN.includes(name)) throw new Error('Unknown add-on');
  if (busy.has(name)) return busy.get(name);
  const job = (async () => {
    const { pack, sha } = fromSource() ? readSource(name) : await download(name);
    const names = Object.keys(pack.files || {});
    if (!names.length || !names.includes('wrap.js') || !names.every((f) => FILE_RE.test(f))) throw new Error('Broken add-on');
    // Write to a fresh folder, then swap it in, so a half-written add-on never runs.
    const tmp = `${dirOf(name)}.new`;
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.mkdirSync(tmp, { recursive: true });
    for (const f of names) fs.writeFileSync(path.join(tmp, f), String(pack.files[f]));
    fs.writeFileSync(path.join(tmp, 'manifest.json'), JSON.stringify({ name, version: app.getVersion(), sha, files: names, at: Date.now() }));
    fs.rmSync(dirOf(name), { recursive: true, force: true });
    fs.renameSync(tmp, dirOf(name));
    return true;
  })();
  busy.set(name, job);
  try { return await job; } finally { busy.delete(name); }
}
function remove(name) {
  if (!KNOWN.includes(name)) return false;
  fs.rmSync(dirOf(name), { recursive: true, force: true });
  return true;
}
// After Stratos updates itself, installed add-ons are fetched again for the new version.
async function refreshAll(log) {
  if (fromSource()) return;
  for (const name of KNOWN) {
    const m = manifest(name);
    if (m && m.version !== app.getVersion()) { try { await install(name); } catch (e) { log?.(`[addons] ${name}: ${e.message}`); } }
  }
}
// An installed add-on's files (from the repo when running from source, so edits show at once).
function read(name, f) {
  const m = manifest(name);
  if (!m || !FILE_RE.test(f) || !m.files.includes(f)) return null;
  const p = path.join(fromSource() && fs.existsSync(path.join(srcDir(name), f)) ? srcDir(name) : dirOf(name), f);
  try { return fs.readFileSync(p, 'utf8'); } catch { return null; }
}
// What a page the add-on runs on gets: its styles (put in before the page draws) and its script.
const BUNDLES = { schoology: { css: 'theme.css', js: 'wrap.js' } };
function bundle(name) {
  const b = BUNDLES[name];
  if (!b || !installed(name)) return null;
  const css = read(name, b.css);
  const js = read(name, b.js);
  return css == null || js == null ? null : { css, js };
}

module.exports = { init, installed, installing, install, remove, refreshAll, bundle };
