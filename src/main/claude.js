'use strict';
// Claude, built into Stratos (ported from Ember).
//  * Runs the user's own `claude` CLI (Claude Code, signed in with their Claude plan) in
//    streaming JSON mode. Nothing goes through a Stratos server.
//  * Lets Claude see and drive the browser through a small MCP server on 127.0.0.1 (random
//    port, secret token in the path). Chat mode gets read-only tools; Agent mode can click,
//    type and browse, and asks first unless the user turned that off.
//  * Private tabs are invisible to Claude.
const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');

// ---------------------------------------------------------------- claude CLI
let claudePath = null;
function findClaude() {
  if (claudePath && fs.existsSync(claudePath)) return claudePath;
  const home = os.homedir();
  const exe = process.platform === 'win32' ? 'claude.exe' : 'claude';
  const candidates = [
    path.join(home, '.local', 'bin', exe),
    path.join(home, '.claude', 'local', exe),
    '/opt/homebrew/bin/claude',
    '/usr/local/bin/claude',
    path.join(home, '.npm-global', 'bin', exe),
  ];
  for (const c of candidates) if (fs.existsSync(c)) return (claudePath = c);
  try {
    const p = process.platform === 'win32'
      ? execFileSync('where', ['claude'], { encoding: 'utf8', timeout: 5000, windowsHide: true }).split(/\r?\n/)[0].trim()
      : execFileSync(process.env.SHELL || '/bin/zsh', ['-lc', 'command -v claude'], { encoding: 'utf8', timeout: 5000 }).trim();
    if (p && fs.existsSync(p)) return (claudePath = p);
  } catch { /* not installed */ }
  return null;
}

function cliEnv() {
  const env = { ...process.env };
  for (const k of ['ELECTRON_RUN_AS_NODE', 'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_SSE_PORT']) delete env[k];
  if (process.platform !== 'win32') {
    const extra = [path.join(os.homedir(), '.local/bin'), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin'];
    env.PATH = [...new Set([...(env.PATH || '').split(':').filter(Boolean), ...extra])].join(':');
  }
  return env;
}

// ---------------------------------------------------------------- tools
const READ_TOOLS = ['list_tabs', 'get_page_content', 'get_selection', 'screenshot', 'search_bookmarks', 'search_history'];

const TOOLS = [
  { name: 'list_tabs', description: 'List the open tabs (id, title, url, which is active). Essentials (pinned sites) are included.', inputSchema: { type: 'object', properties: {} } },
  { name: 'get_page_content', description: 'Read the current (or given) tab: title, URL, visible text, and a numbered list of interactive elements. Use the element numbers with click / type_text. Call again after the page changes, since numbers are reassigned.', inputSchema: { type: 'object', properties: { tab_id: { type: 'number', description: 'Tab id (defaults to the active tab)' }, max_chars: { type: 'number', description: 'Max characters of page text (default 12000)' } } } },
  { name: 'get_selection', description: 'Get the text the user has selected in the active tab.', inputSchema: { type: 'object', properties: {} } },
  { name: 'screenshot', description: 'Take a screenshot of the visible part of the active (or given) tab.', inputSchema: { type: 'object', properties: { tab_id: { type: 'number' } } } },
  { name: 'search_bookmarks', description: "Search the user's bookmarks by title or URL.", inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } },
  { name: 'search_history', description: "Search the user's browsing history.", inputSchema: { type: 'object', properties: { query: { type: 'string' }, limit: { type: 'number' } }, required: ['query'] } },
  { name: 'navigate', description: 'Load a URL (or a search for plain words) in the active or given tab and wait for it to load.', inputSchema: { type: 'object', properties: { url: { type: 'string' }, tab_id: { type: 'number' } }, required: ['url'] } },
  { name: 'open_tab', description: 'Open a URL in a new tab and switch to it.', inputSchema: { type: 'object', properties: { url: { type: 'string' }, background: { type: 'boolean' } }, required: ['url'] } },
  { name: 'switch_tab', description: 'Make the given tab active.', inputSchema: { type: 'object', properties: { tab_id: { type: 'number' } }, required: ['tab_id'] } },
  { name: 'close_tab', description: 'Close a tab.', inputSchema: { type: 'object', properties: { tab_id: { type: 'number' } }, required: ['tab_id'] } },
  { name: 'go_back', description: 'Go back in the active tab.', inputSchema: { type: 'object', properties: {} } },
  { name: 'go_forward', description: 'Go forward in the active tab.', inputSchema: { type: 'object', properties: {} } },
  { name: 'reload', description: 'Reload the active tab.', inputSchema: { type: 'object', properties: {} } },
  { name: 'click', description: 'Click an element in the active tab, by element number from get_page_content, or by its visible text.', inputSchema: { type: 'object', properties: { element: { type: 'number' }, text: { type: 'string', description: 'Visible text/label of the element, used if element number is not given' } } } },
  { name: 'type_text', description: 'Type text into an input/textarea/editable element (by element number). Optionally clear it first and press Enter afterwards.', inputSchema: { type: 'object', properties: { element: { type: 'number' }, text: { type: 'string' }, clear: { type: 'boolean' }, submit: { type: 'boolean' } }, required: ['text'] } },
  { name: 'press_key', description: 'Press a key in the active tab, e.g. Enter, Tab, Escape, Backspace, ArrowDown, PageDown, or with modifiers like "Cmd+A".', inputSchema: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'] } },
  { name: 'scroll', description: 'Scroll the active tab.', inputSchema: { type: 'object', properties: { direction: { type: 'string', enum: ['up', 'down', 'top', 'bottom'] }, amount: { type: 'number', description: 'Pixels (default: one screen)' } }, required: ['direction'] } },
  { name: 'run_javascript', description: 'Run JavaScript in the active tab and return the JSON-serialisable result. Use when the other tools are not enough.', inputSchema: { type: 'object', properties: { code: { type: 'string', description: 'An expression or IIFE; promises are awaited.' } }, required: ['code'] } },
  { name: 'wait', description: 'Wait for the active tab to finish loading, or for a number of milliseconds (max 10000).', inputSchema: { type: 'object', properties: { ms: { type: 'number' } } } },
];

const INDEX_SCRIPT = `(() => {
  const MAX = 350
  document.querySelectorAll('[data-stratos-id]').forEach(e => e.removeAttribute('data-stratos-id'))
  const sel = 'a[href],button,input:not([type=hidden]),select,textarea,summary,[role=button],[role=link],[role=tab],[role=menuitem],[role=checkbox],[role=option],[role=switch],[role=combobox],[role=textbox],[contenteditable=""],[contenteditable=true],[onclick]'
  const out = []
  let i = 0
  for (const el of document.querySelectorAll(sel)) {
    const r = el.getBoundingClientRect()
    if (r.width < 2 || r.height < 2) continue
    const st = getComputedStyle(el)
    if (st.visibility === 'hidden' || st.display === 'none' || +st.opacity === 0) continue
    const inView = r.bottom > 0 && r.top < innerHeight && r.right > 0 && r.left < innerWidth
    i++
    el.setAttribute('data-stratos-id', i)
    const tag = el.tagName.toLowerCase()
    let label = (el.getAttribute('aria-label') || (tag === 'input' || tag === 'textarea' ? '' : el.innerText) || el.getAttribute('placeholder') || el.title || el.getAttribute('alt') || el.name || '').trim().replace(/\\s+/g, ' ').slice(0, 80)
    const val = (tag === 'input' || tag === 'textarea') && el.type !== 'password' && el.value ? ' value="' + String(el.value).slice(0, 60) + '"' : ''
    const kind = el.getAttribute('role') || (tag === 'input' ? 'input[' + (el.type || 'text') + ']' : tag)
    const href = tag === 'a' && el.href && !el.href.startsWith('javascript') ? ' -> ' + el.href.slice(0, 120) : ''
    out.push('[' + i + '] ' + kind + (label ? ' "' + label.replace(/"/g, "'") + '"' : '') + val + href + (inView ? '' : ' (offscreen)'))
    if (i >= MAX) break
  }
  return out
})()`;

// Scroll the element into view and outline it in the workspace color for a moment.
const FLASH = (sel, color) => `(() => {
  const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return null
  el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' })
  const r = el.getBoundingClientRect()
  const d = document.createElement('div')
  d.style.cssText = 'position:fixed;z-index:2147483647;pointer-events:none;border:2px solid ${color};border-radius:8px;box-shadow:0 0 0 5px ${color}40,0 0 24px ${color}66;transition:opacity .5s;left:' + (r.left - 3) + 'px;top:' + (r.top - 3) + 'px;width:' + (r.width + 6) + 'px;height:' + (r.height + 6) + 'px'
  document.documentElement.appendChild(d)
  setTimeout(() => { d.style.opacity = 0; setTimeout(() => d.remove(), 600) }, 700)
  return { x: r.left + r.width / 2, y: r.top + r.height / 2, tag: el.tagName.toLowerCase(), label: (el.getAttribute('aria-label') || el.innerText || el.value || el.placeholder || '').trim().slice(0, 60) }
})()`;

const KEYMAP = { enter: 'Return', return: 'Return', tab: 'Tab', escape: 'Escape', esc: 'Escape', backspace: 'Backspace', delete: 'Delete', arrowdown: 'Down', arrowup: 'Up', arrowleft: 'Left', arrowright: 'Right', down: 'Down', up: 'Up', left: 'Left', right: 'Right', pagedown: 'PageDown', pageup: 'PageUp', home: 'Home', end: 'End', space: 'Space', ' ': 'Space' };
const MODMAP = { cmd: 'meta', command: 'meta', meta: 'meta', ctrl: 'control', control: 'control', alt: 'alt', option: 'alt', shift: 'shift' };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const trim = (s, n) => { s = String(s || ''); return s.length > n ? `${s.slice(0, n - 1)}…` : s; };
const isPageUrl = (u) => /^(https?|file):/i.test(u || '');

function waitForLoad(wc, timeout = 15000) {
  return new Promise((resolve) => {
    if (wc.isDestroyed() || !wc.isLoading()) return resolve();
    const t = setTimeout(done, timeout);
    function done() { clearTimeout(t); if (!wc.isDestroyed()) wc.removeListener('did-stop-loading', done); resolve(); }
    wc.once('did-stop-loading', done);
  });
}

// ---------------------------------------------------------------- controller
// `browser` is how this talks to Stratos (see main.js):
//   tabs() -> [{ id, title, url, active }]    (private tabs left out)
//   wcFor(id?) -> webContents of that tab (the active one by default), loading it if needed
//   open(url, background) -> id, activate(id), close(id), toUrl(text)
//   bookmarks(q, n), history(q, n), settings() -> { aiModel, aiPermission }, accent()
//   send(event) -> to the Claude panel
class Claude {
  constructor({ browser, workDir }) {
    this.b = browser;
    this.workDir = workDir;
    fs.mkdirSync(workDir, { recursive: true });
    this.token = crypto.randomBytes(24).toString('hex');
    this.port = null;
    this.run = null;       // { proc }
    this.session = null;   // claude session id, for follow-up questions
    this.pending = new Map();
  }

  async start() {
    this.server = http.createServer((req, res) => this.handleHttp(req, res));
    await new Promise((r) => this.server.listen(0, '127.0.0.1', r));
    this.port = this.server.address().port;
  }

  status() { const p = findClaude(); return { found: !!p, path: p }; }

  // ---------------- MCP (streamable HTTP, plain JSON responses) ----------------
  handleHttp(req, res) {
    const m = req.url.match(/^\/mcp\/([a-f0-9]+)\/(chat|agent)$/);
    if (!m || !crypto.timingSafeEqual(Buffer.from(m[1].padEnd(48).slice(0, 48)), Buffer.from(this.token))) { res.writeHead(404); return res.end(); }
    const mode = m[2];
    if (req.method === 'DELETE') { res.writeHead(200); return res.end(); }
    if (req.method !== 'POST') { res.writeHead(405); return res.end(); }
    let body = '';
    req.on('data', (c) => { body += c; if (body.length > 5e6) req.destroy(); });
    req.on('end', async () => {
      let msg;
      try { msg = JSON.parse(body); } catch { res.writeHead(400); return res.end(); }
      const batch = Array.isArray(msg) ? msg : [msg];
      const replies = [];
      for (const x of batch) {
        const r = await this.handleRpc(x, mode);
        if (r) replies.push(r);
      }
      if (!replies.length) { res.writeHead(202); return res.end(); }
      res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': 'stratos' });
      res.end(JSON.stringify(Array.isArray(msg) ? replies : replies[0]));
    });
  }

  async handleRpc(m, mode) {
    if (m.id === undefined || m.id === null) return null; // a notification
    const ok = (result) => ({ jsonrpc: '2.0', id: m.id, result });
    try {
      switch (m.method) {
        case 'initialize':
          return ok({ protocolVersion: m.params?.protocolVersion || '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'stratos-browser', version: '1.0.0' } });
        case 'ping': return ok({});
        case 'tools/list':
          return ok({ tools: mode === 'agent' ? TOOLS : TOOLS.filter((t) => READ_TOOLS.includes(t.name)) });
        case 'tools/call': {
          const name = m.params?.name;
          if (mode !== 'agent' && !READ_TOOLS.includes(name)) return ok({ content: [{ type: 'text', text: 'This tool only works in Agent mode. Ask the user to switch Claude to Agent mode (top of the panel).' }], isError: true });
          return ok({ content: await this.callTool(name, m.params?.arguments || {}) });
        }
        default:
          return { jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'Method not found' } };
      }
    } catch (e) {
      return ok({ content: [{ type: 'text', text: `Error: ${e.message || e}` }], isError: true });
    }
  }

  async confirm(text) {
    if (this.b.settings().aiPermission !== 'ask') return true;
    const id = crypto.randomBytes(6).toString('hex');
    this.b.send({ type: 'confirm', id, text });
    return new Promise((resolve) => {
      const t = setTimeout(() => { this.pending.delete(id); resolve(false); }, 120000);
      this.pending.set(id, (v) => { clearTimeout(t); resolve(v); });
    });
  }

  answerConfirm(id, allow) {
    const fn = this.pending.get(id);
    if (fn) { this.pending.delete(id); fn(!!allow); }
  }

  async callTool(name, a) {
    const b = this.b;
    const text = (s) => [{ type: 'text', text: s }];
    const activity = (label) => b.send({ type: 'activity', label });
    const wcOf = (id) => {
      const wc = b.wcFor(id ?? undefined);
      if (!wc) throw new Error(id != null ? `No tab with id ${id}` : 'No active tab');
      return wc;
    };
    const pageLine = (wc) => `Page now: "${wc.getTitle()}" — ${wc.getURL()}`;
    if (!READ_TOOLS.includes(name) && !(await this.confirm(describeAction(name, a)))) return text('The user declined this action.');

    switch (name) {
      case 'list_tabs': {
        activity('Looking at your tabs');
        return text(b.tabs().map((t) => `${t.active ? '* ' : '  '}[${t.id}] ${t.title || 'Untitled'} — ${t.url}`).join('\n') || 'No tabs');
      }
      case 'get_page_content': {
        const wc = wcOf(a.tab_id);
        activity(`Reading “${trim(wc.getTitle(), 40)}”`);
        await waitForLoad(wc, 8000);
        const max = Math.min(a.max_chars || 12000, 60000);
        const [pageText, elements] = await Promise.all([
          wc.executeJavaScript('(document.body ? document.body.innerText : \'\').replace(/\\n{3,}/g, \'\\n\\n\')', true).catch(() => ''),
          wc.executeJavaScript(INDEX_SCRIPT, true).catch(() => []),
        ]);
        return text(`Title: ${wc.getTitle()}\nURL: ${wc.getURL()}\n\n--- Page text ---\n${String(pageText).slice(0, max)}${pageText.length > max ? '\n…(truncated)' : ''}\n\n--- Interactive elements ---\n${elements.join('\n') || '(none found)'}`);
      }
      case 'get_selection': {
        const s = await wcOf().executeJavaScript('String(getSelection())', true).catch(() => '');
        return text(s || '(nothing selected)');
      }
      case 'screenshot': {
        const wc = wcOf(a.tab_id);
        activity('Taking a screenshot');
        let img = await wc.capturePage();
        if (img.getSize().width > 1280) img = img.resize({ width: 1280 });
        return [{ type: 'image', data: img.toJPEG(72).toString('base64'), mimeType: 'image/jpeg' }];
      }
      case 'search_bookmarks': {
        activity('Searching your bookmarks');
        const r = b.bookmarks(a.query || '', 20);
        return text(r.map((x) => `${x.title || x.url} — ${x.url}`).join('\n') || 'No matching bookmarks');
      }
      case 'search_history': {
        activity('Searching your history');
        const r = b.history(a.query || '', Math.min(a.limit || 20, 100));
        return text(r.map((h) => `${new Date(h.time).toLocaleString()}  ${h.title} — ${h.url}`).join('\n') || 'No matching history');
      }
      case 'navigate': {
        const wc = wcOf(a.tab_id);
        activity(`Going to ${trim(a.url, 50)}`);
        wc.loadURL(b.toUrl(a.url)).catch(() => {});
        await sleep(300); await waitForLoad(wc);
        return text(pageLine(wc));
      }
      case 'open_tab': {
        activity(`Opening ${trim(a.url, 50)}`);
        const id = b.open(b.toUrl(a.url), !!a.background);
        const wc = wcOf(id);
        await sleep(300); await waitForLoad(wc);
        return text(`Opened tab [${id}]. ${pageLine(wc)}`);
      }
      case 'switch_tab': {
        const wc = wcOf(a.tab_id);
        b.activate(a.tab_id);
        return text(`Switched to [${a.tab_id}]. ${pageLine(wc)}`);
      }
      case 'close_tab': {
        wcOf(a.tab_id);
        b.close(a.tab_id);
        return text(`Closed tab ${a.tab_id}`);
      }
      case 'go_back': { const wc = wcOf(); wc.navigationHistory.goBack(); await sleep(300); await waitForLoad(wc); return text(pageLine(wc)); }
      case 'go_forward': { const wc = wcOf(); wc.navigationHistory.goForward(); await sleep(300); await waitForLoad(wc); return text(pageLine(wc)); }
      case 'reload': { const wc = wcOf(); wc.reload(); await sleep(300); await waitForLoad(wc); return text(pageLine(wc)); }
      case 'click': {
        const wc = wcOf();
        let selector;
        if (a.element != null) selector = `[data-stratos-id="${Number(a.element)}"]`;
        else if (a.text) {
          await wc.executeJavaScript(INDEX_SCRIPT, true);
          const found = await wc.executeJavaScript(`(() => { const q = ${JSON.stringify(String(a.text).toLowerCase().trim())}; const lab = el => (el.getAttribute('aria-label') || el.innerText || el.value || el.placeholder || '').toLowerCase().trim(); const els = [...document.querySelectorAll('[data-stratos-id]')]; const hit = els.find(el => lab(el) === q) || els.find(el => lab(el).includes(q)); return hit ? hit.dataset.stratosId : null })()`, true);
          if (!found) return text(`No clickable element with text "${a.text}". Call get_page_content to see the elements.`);
          selector = `[data-stratos-id="${found}"]`;
        } else return text('Give element or text.');
        const info = await wc.executeJavaScript(FLASH(selector, b.accent()), true);
        if (!info) return text('Element not found: the page may have changed. Call get_page_content again.');
        activity(`Clicking “${trim(info.label || info.tag, 40)}”`);
        await sleep(120);
        const z = wc.getZoomFactor();
        const x = Math.round(info.x * z); const y = Math.round(info.y * z);
        wc.sendInputEvent({ type: 'mouseMove', x, y });
        wc.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 });
        wc.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: 1 });
        await sleep(700); await waitForLoad(wc, 10000);
        return text(`Clicked ${info.tag} "${info.label}". ${pageLine(wc)}`);
      }
      case 'type_text': {
        const wc = wcOf();
        if (a.element != null) {
          const sel = `[data-stratos-id="${Number(a.element)}"]`;
          const info = await wc.executeJavaScript(FLASH(sel, b.accent()), true);
          if (!info) return text('Element not found: call get_page_content again.');
          const z = wc.getZoomFactor();
          const x = Math.round(info.x * z); const y = Math.round(info.y * z);
          wc.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 });
          wc.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: 1 });
          await sleep(100);
          await wc.executeJavaScript(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (el && document.activeElement !== el) el.focus() })()`, true);
        }
        activity(`Typing “${trim(a.text, 40)}”`);
        if (a.clear) {
          await wc.executeJavaScript('(() => { const el = document.activeElement; if (el && \'select\' in el && (el.tagName === \'INPUT\' || el.tagName === \'TEXTAREA\')) el.select(); else document.execCommand(\'selectAll\') })()', true);
          wc.sendInputEvent({ type: 'keyDown', keyCode: 'Backspace' }); wc.sendInputEvent({ type: 'keyUp', keyCode: 'Backspace' });
        }
        await wc.insertText(String(a.text));
        if (a.submit) {
          await sleep(80);
          wc.sendInputEvent({ type: 'keyDown', keyCode: 'Return' });
          wc.sendInputEvent({ type: 'char', keyCode: '\r' });
          wc.sendInputEvent({ type: 'keyUp', keyCode: 'Return' });
          await sleep(700); await waitForLoad(wc, 10000);
        }
        return text(`Typed text${a.submit ? ' and pressed Enter' : ''}. ${pageLine(wc)}`);
      }
      case 'press_key': {
        const wc = wcOf();
        const parts = String(a.key).split('+').map((s) => s.trim());
        const keyName = parts.pop();
        const modifiers = parts.map((p) => MODMAP[p.toLowerCase()]).filter(Boolean);
        const keyCode = KEYMAP[keyName.toLowerCase()] || keyName;
        activity(`Pressing ${a.key}`);
        wc.sendInputEvent({ type: 'keyDown', keyCode, modifiers });
        if (keyCode === 'Return') wc.sendInputEvent({ type: 'char', keyCode: '\r', modifiers });
        else if (keyCode.length === 1 && !modifiers.some((m) => m === 'meta' || m === 'control')) wc.sendInputEvent({ type: 'char', keyCode, modifiers });
        wc.sendInputEvent({ type: 'keyUp', keyCode, modifiers });
        await sleep(400); await waitForLoad(wc, 8000);
        return text(`Pressed ${a.key}. ${pageLine(wc)}`);
      }
      case 'scroll': {
        const wc = wcOf();
        activity(`Scrolling ${a.direction}`);
        const amt = a.amount ? Number(a.amount) : null;
        const js = { up: `scrollBy(0, -(${amt} || innerHeight * 0.85))`, down: `scrollBy(0, ${amt} || innerHeight * 0.85)`, top: 'scrollTo(0, 0)', bottom: 'scrollTo(0, document.documentElement.scrollHeight)' }[a.direction] || 'void 0';
        const pos = await wc.executeJavaScript(`(async () => { ${js}; await new Promise(r => setTimeout(r, 250)); return { y: Math.round(scrollY), h: document.documentElement.scrollHeight, vh: innerHeight } })()`, true).catch(() => null);
        return text(pos ? `Scrolled. Position ${pos.y}px of ${pos.h}px (viewport ${pos.vh}px).` : 'Scrolled.');
      }
      case 'run_javascript': {
        const wc = wcOf();
        activity('Running a script on the page');
        const r = await wc.executeJavaScript(`(async () => { const __r = await (${a.code}); try { return JSON.stringify(__r, null, 1) } catch { return String(__r) } })()`, true)
          .catch(() => wc.executeJavaScript(`(async () => { const __r = await (async () => { ${a.code} })(); try { return JSON.stringify(__r, null, 1) } catch { return String(__r) } })()`, true));
        return text(String(r ?? 'undefined').slice(0, 30000));
      }
      case 'wait': {
        const wc = wcOf();
        if (a.ms) await sleep(Math.min(Number(a.ms), 10000));
        else await waitForLoad(wc);
        return text(`Done waiting. ${pageLine(wc)}`);
      }
      default: throw new Error(`Unknown tool ${name}`);
    }
  }

  // ---------------- conversations ----------------
  reset() { this.stop(); this.session = null; }

  stop() {
    if (this.run) { this.run.stopped = true; try { this.run.proc?.kill('SIGTERM'); } catch { /* gone */ } this.run = null; }
    for (const fn of this.pending.values()) fn(false);
    this.pending.clear();
  }

  async context(includePage) {
    const tabs = this.b.tabs();
    const active = tabs.find((t) => t.active);
    const lines = [];
    if (active) {
      lines.push(`Active tab [${active.id}]: "${active.title}" — ${active.url}`);
      const wc = isPageUrl(active.url) ? this.b.wcFor(active.id) : null;
      if (wc) {
        const sel = await wc.executeJavaScript('String(getSelection()).slice(0, 4000)', true).catch(() => '');
        if (sel) lines.push(`User's selected text:\n"""${sel}"""`);
        if (includePage) {
          const txt = await wc.executeJavaScript('(document.body ? document.body.innerText : \'\').replace(/\\n{3,}/g, \'\\n\\n\').slice(0, 14000)', true).catch(() => '');
          if (txt) lines.push(`Visible page text (may be truncated):\n"""${txt}"""`);
        }
      }
    } else lines.push('No regular tab is active (it may be a private tab, which Claude cannot see).');
    const others = tabs.filter((x) => x !== active).slice(0, 25);
    if (others.length) lines.push(`Other open tabs:\n${others.map((x) => `  [${x.id}] ${trim(x.title, 60)} — ${trim(x.url, 100)}`).join('\n')}`);
    return lines.join('\n\n');
  }

  async ask({ prompt, mode = 'chat', includePage = true }) {
    // A question asked while another is running replaces it: the old run goes quiet.
    if (this.run) this.run.superseded = true;
    this.stop();
    const run = { proc: null, superseded: false };
    this.run = run;
    const send = (ev) => { if (!run.superseded) this.b.send(ev); };
    const bin = findClaude();
    if (!bin) {
      send({ type: 'error', message: 'Claude Code isn’t installed. Install it from claude.com/code, run `claude` once in Terminal to sign in with your Claude plan, then try again.' });
      send({ type: 'done' });
      return;
    }
    mode = mode === 'agent' ? 'agent' : 'chat';
    const ctx = await this.context(includePage);
    const fullPrompt = `<browser_context>\n${ctx}\n</browser_context>\n\n${prompt}`;
    const mcpConfig = JSON.stringify({ mcpServers: { stratos: { type: 'http', url: `http://127.0.0.1:${this.port}/mcp/${this.token}/${mode}` } } });
    const allowed = mode === 'agent' ? ['mcp__stratos', 'WebSearch', 'WebFetch'] : [...READ_TOOLS.map((n) => `mcp__stratos__${n}`), 'WebSearch', 'WebFetch'];
    const args = [
      '-p',
      '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
      '--setting-sources', 'project',
      '--strict-mcp-config', '--mcp-config', mcpConfig,
      '--tools', 'WebSearch', 'WebFetch',
      '--allowedTools', ...allowed,
      '--append-system-prompt', systemPrompt(mode),
    ];
    const model = this.b.settings().aiModel;
    if (model && model !== 'default') args.push('--model', model);
    if (this.session) args.push('--resume', this.session);

    if (run.superseded) return; // another question came in while the page was being read
    if (run.stopped) { send({ type: 'done' }); return; } // Stop pressed while the page was being read
    const proc = spawn(bin, args, { cwd: this.workDir, env: cliEnv(), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    run.proc = proc;
    proc.stdin.end(fullPrompt);
    send({ type: 'start' });

    let buf = '';
    let stderr = '';
    let gotResult = false;
    let sawText = false;
    proc.stdout.on('data', (chunk) => {
      buf += chunk;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!line) continue;
        let ev;
        try { ev = JSON.parse(line); } catch { continue; }
        if (ev.type === 'system' && ev.subtype === 'init' && ev.session_id) this.session = ev.session_id;
        else if (ev.type === 'stream_event') {
          const e = ev.event;
          if (e?.type === 'content_block_delta' && e.delta?.type === 'text_delta') { sawText = true; send({ type: 'text', text: e.delta.text }); }
          else if (e?.type === 'content_block_start' && e.content_block?.type === 'tool_use') {
            const n = e.content_block.name || '';
            if (!n.startsWith('mcp__stratos__')) send({ type: 'activity', label: n === 'WebSearch' ? 'Searching the web' : n === 'WebFetch' ? 'Reading a web page' : `Using ${n}` });
          } else if (e?.type === 'message_start') send({ type: 'turn' });
        } else if (ev.type === 'result') {
          gotResult = true;
          if (ev.session_id) this.session = ev.session_id;
          if (ev.is_error) send({ type: 'error', message: friendlyError(ev.result || ev.error || stderr) });
          else if (!sawText && ev.result) send({ type: 'text', text: ev.result });
        }
      }
    });
    proc.stderr.on('data', (d) => { stderr += d; if (stderr.length > 20000) stderr = stderr.slice(-20000); });
    proc.on('close', (code) => {
      if (this.run === run) this.run = null;
      if (!gotResult && code !== 0 && code !== null) {
        if (/session|resume/i.test(stderr)) this.session = null;
        send({ type: 'error', message: friendlyError(stderr || `Claude exited with code ${code}`) });
      }
      send({ type: 'done' });
    });
    proc.on('error', (err) => send({ type: 'error', message: err.message }));
  }

  // One-shot answer with no tools and no panel (Rewrite with Claude).
  quick(prompt) {
    return new Promise((resolve, reject) => {
      const bin = findClaude();
      if (!bin) return reject(new Error('Claude Code isn’t installed.'));
      const args = ['-p', '--output-format', 'json', '--setting-sources', 'project', '--strict-mcp-config', '--tools', '', '--no-session-persistence'];
      const model = this.b.settings().aiModel;
      if (model && model !== 'default') args.push('--model', model);
      const proc = spawn(bin, args, { cwd: this.workDir, env: cliEnv(), windowsHide: true });
      let out = ''; let err = '';
      proc.stdout.on('data', (d) => { out += d; });
      proc.stderr.on('data', (d) => { err += d; });
      proc.on('error', reject);
      proc.on('close', () => {
        try { const j = JSON.parse(out); if (j.is_error) reject(new Error(friendlyError(j.result))); else resolve(j.result); } catch { reject(new Error(friendlyError(err || out))); }
      });
      proc.stdin.end(prompt);
    });
  }
}

function describeAction(name, a) {
  switch (name) {
    case 'navigate': return `Go to ${a.url}`;
    case 'open_tab': return `Open a new tab: ${a.url}`;
    case 'switch_tab': return `Switch to tab ${a.tab_id}`;
    case 'close_tab': return `Close tab ${a.tab_id}`;
    case 'click': return a.element != null ? `Click element #${a.element}` : `Click “${a.text}”`;
    case 'type_text': return `Type “${trim(a.text, 80)}”${a.submit ? ' and press Enter' : ''}`;
    case 'press_key': return `Press ${a.key}`;
    case 'run_javascript': return `Run a script on the page:\n${trim(a.code, 300)}`;
    case 'scroll': return `Scroll ${a.direction}`;
    default: return name.replace(/_/g, ' ');
  }
}

function friendlyError(s) {
  s = String(s || '').trim();
  if (/not logged in|please run \/login|authenticate|unauthorized|invalid api key|\b401\b/i.test(s)) return 'Claude Code isn’t signed in. Open Terminal, run `claude`, and sign in with your Claude account, then try again.';
  if (/usage limit|rate limit|\b429\b/i.test(s)) return `You’ve hit your Claude usage limit for now. ${s.slice(0, 200)}`;
  return s.slice(0, 600) || 'Something went wrong talking to Claude.';
}

function systemPrompt(mode) {
  return `You are Claude, the assistant built into Stratos, the user's web browser. You live in a panel docked beside the page they're viewing.
Each message starts with a <browser_context> block describing the active tab (often with its text and the user's selection): use it to answer questions about "this page", "this article", "this email" and so on.
You have browser tools (mcp__stratos__*).${mode === 'agent'
    ? ` AGENT MODE IS ON: you can operate the browser: open, switch and close tabs, navigate, click, type, press keys, scroll, run JavaScript, take screenshots. To act on a page, call get_page_content for numbered elements, then click / type_text by number; read the page again after it changes. Work step by step until the task is done, then say what you did in a sentence or two.
Safety: never submit payments or purchases, send emails or messages, delete data, or change account security settings unless the user asked for that exact action in this conversation. Never type passwords the user hasn't given you. If a step needs the user (login, 2FA, CAPTCHA), stop and tell them.`
    : ` You're in CHAT mode: you can read tabs, the selection, bookmarks and history, and take screenshots, but not click or type. If the user asks you to do something on a page, tell them to switch on Agent mode (the switch at the top of this panel).`}
You can also search the web (WebSearch/WebFetch) when the page isn't enough.
Style: concise, friendly, well-formatted Markdown (short paragraphs, bullets, tables when they help). Link sources with Markdown links. Don't repeat the browser context back to the user.`;
}

module.exports = { Claude, findClaude };
