'use strict';
/* global renderMarkdown */
// The Claude side panel (ported from Ember's AI panel, restyled for Stratos).
const $ = (s) => document.querySelector(s);
const el = (tag, cls, html) => { const n = document.createElement(tag); if (cls) n.className = cls; if (html != null) n.innerHTML = html; return n; };
const escapeHtml = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const SEND_SVG = '<svg viewBox="0 0 24 24"><path d="M12 19V5M5 12l7-7 7 7"/></svg>';
const STOP_SVG = '<svg viewBox="0 0 24 24" style="width:12px;height:12px"><rect x="5" y="5" width="14" height="14" rx="2" fill="currentColor"/></svg>';
const COPY_SVG = '<svg viewBox="0 0 24 24"><rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h10"/></svg>';
const SUMMARIZE = 'Summarize this page. Start with a one-sentence TL;DR, then the key points as bullets. Mention anything I should act on.';

const log = $('#log');
const input = $('#input');
const sendBtn = $('#send');
let settings = { aiMode: 'chat', aiIncludePage: true, aiModel: 'default', aiPermission: 'ask' };
let busy = false;
let cur = null;           // the assistant message being streamed: { el, body, text }
let liveActivity = null;
let thinkingEl = null;

// ---------------- mode, context, model
function setMode(m, persist = true) {
  settings.aiMode = m;
  $('#mode').classList.toggle('agent', m === 'agent');
  document.querySelectorAll('#mode button').forEach((b) => b.classList.toggle('on', b.dataset.mode === m));
  $('#agentNote').hidden = m !== 'agent';
  input.placeholder = m === 'agent' ? 'Tell Claude what to do in your browser…' : 'Ask Claude about this page…';
  if (persist) window.claude.set('aiMode', m);
}
document.querySelectorAll('#mode button').forEach((b) => b.addEventListener('click', () => setMode(b.dataset.mode)));

function renderPerm() {
  const p = $('#perm');
  p.innerHTML = settings.aiPermission === 'ask'
    ? 'It asks before each action. <button id="permT">Stop asking</button>'
    : 'It acts without asking. <button id="permT">Ask first</button>';
  $('#permT').onclick = () => { settings.aiPermission = settings.aiPermission === 'ask' ? 'auto' : 'ask'; window.claude.set('aiPermission', settings.aiPermission); renderPerm(); };
}
function renderCtx() { $('#pageCtx').classList.toggle('on', settings.aiIncludePage !== false); }
$('#pageCtx').addEventListener('click', () => { settings.aiIncludePage = settings.aiIncludePage === false; window.claude.set('aiIncludePage', settings.aiIncludePage); renderCtx(); });
$('#model').addEventListener('change', (e) => { settings.aiModel = e.target.value; window.claude.set('aiModel', settings.aiModel); });

$('#new').addEventListener('click', () => {
  window.claude.reset();
  busy = false; cur = null; liveActivity = null; hideThinking();
  log.querySelectorAll('.msg, .activity, .err, .confirm, .thinking').forEach((n) => n.remove());
  $('#empty').hidden = false;
  updateSend();
  input.focus();
});
document.querySelectorAll('#empty .chips button').forEach((b) => b.addEventListener('click', () => {
  const q = b.dataset.q;
  ask(q === 'summarize' ? SUMMARIZE : q, b.textContent.trim());
}));

// ---------------- composer
function autosize() { input.style.height = 'auto'; input.style.height = `${Math.min(input.scrollHeight, 160)}px`; updateSend(); }
input.addEventListener('input', autosize);
input.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); if (!busy) submit(); }
  if (e.key === 'Escape') { if (busy) window.claude.stop(); else window.claude.focusPage(); }
});
sendBtn.addEventListener('click', () => (busy ? window.claude.stop() : submit()));
function submit() {
  const q = input.value.trim();
  if (!q) return;
  input.value = ''; autosize();
  ask(q);
}
function updateSend() {
  sendBtn.classList.toggle('stop', busy);
  sendBtn.innerHTML = busy ? STOP_SVG : SEND_SVG;
  sendBtn.disabled = !busy && !input.value.trim();
  sendBtn.title = busy ? 'Stop (Esc)' : 'Send (Enter)';
}
const scrollLog = () => requestAnimationFrame(() => { log.scrollTop = log.scrollHeight; });

function ask(prompt, label) {
  $('#empty').hidden = true;
  const u = el('div', 'msg user');
  const b = el('div', 'bubble');
  b.textContent = label || prompt;
  u.append(b);
  log.append(u);
  cur = null;
  showThinking();
  busy = true; updateSend();
  scrollLog();
  window.claude.ask({ prompt, mode: settings.aiMode, includePage: settings.aiIncludePage !== false });
}

function showThinking() { hideThinking(); thinkingEl = el('div', 'thinking', '<i></i><i></i><i></i>'); log.append(thinkingEl); }
function hideThinking() { thinkingEl?.remove(); thinkingEl = null; }

function ensureAssistant() {
  if (cur) return cur;
  hideThinking();
  const m = el('div', 'msg assistant');
  const body = el('div', 'body');
  const tools = el('div', 'tools', `<button class="copy">${COPY_SVG}Copy</button>`);
  m.append(body, tools);
  log.append(m);
  const me = { el: m, body, text: '' };
  cur = me;
  tools.querySelector('.copy').addEventListener('click', (e) => {
    navigator.clipboard.writeText(me.text);
    const btn = e.currentTarget; btn.lastChild.textContent = 'Copied';
    setTimeout(() => { btn.lastChild.textContent = 'Copy'; }, 1200);
  });
  return cur;
}

// Streamed text is drawn at most once a frame. Every message with new text is drawn (not just
// the latest), and a timer stands in for the frame when the panel isn't being painted.
const dirty = new Set();
let flushTimer = null;
function flush() {
  if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
  if (!dirty.size) return;
  const nearBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 80;
  for (const c of dirty) c.body.innerHTML = renderMarkdown(c.text);
  dirty.clear();
  if (nearBottom) log.scrollTop = log.scrollHeight;
}
function renderCur() {
  if (!cur) return;
  dirty.add(cur);
  if (flushTimer) return;
  flushTimer = setTimeout(flush, 60);
  requestAnimationFrame(flush);
}
function endActivity() { if (liveActivity) { liveActivity.classList.remove('live'); liveActivity = null; } }

function onEvent(ev) {
  switch (ev.type) {
    case 'start': break;
    case 'turn': if (cur && cur.text) cur = null; break; // a new turn after a tool call
    case 'text': {
      endActivity();
      const c = ensureAssistant();
      c.text += ev.text;
      renderCur();
      break;
    }
    case 'activity': {
      hideThinking(); endActivity();
      if (cur && !cur.text) cur.el.remove();
      cur = null;
      const a = el('div', 'activity live', `<span class="dot"></span><span>${escapeHtml(ev.label)}</span>`);
      log.append(a);
      liveActivity = a;
      scrollLog();
      break;
    }
    case 'confirm': {
      hideThinking(); endActivity();
      const c = el('div', 'confirm', `<div class="q"><b>Claude wants to:</b> ${escapeHtml(ev.text)}</div><div class="row"><button class="allow">Allow</button><button class="deny">Deny</button></div>`);
      const done = (allow) => { c.querySelector('.row').textContent = allow ? 'Allowed' : 'Denied'; window.claude.confirm(ev.id, allow); };
      c.querySelector('.allow').addEventListener('click', () => done(true));
      c.querySelector('.deny').addEventListener('click', () => done(false));
      log.append(c);
      scrollLog();
      break;
    }
    case 'error': {
      hideThinking(); endActivity();
      const e = el('div', 'err');
      e.innerHTML = escapeHtml(ev.message).replace(/`([^`]+)`/g, '<code>$1</code>');
      log.append(e);
      scrollLog();
      break;
    }
    case 'done':
      hideThinking(); endActivity();
      busy = false; updateSend();
      if (cur) dirty.add(cur);
      flush();
      cur = null;
      break;
    default: break;
  }
}

// Links in answers open in a new tab; code blocks copy.
log.addEventListener('click', (e) => {
  const a = e.target.closest('a[data-href]');
  if (a) { e.preventDefault(); window.claude.open(a.dataset.href); return; }
  const cp = e.target.closest('.copy-code');
  if (cp) { navigator.clipboard.writeText(cp.nextElementSibling.textContent); cp.textContent = 'Copied'; setTimeout(() => { cp.textContent = 'Copy'; }, 1200); }
});

function applyTheme(t) {
  if (!t) return;
  if (t.accent) document.documentElement.style.setProperty('--accent', t.accent);
  if (t.bg) document.documentElement.style.setProperty('--bg', t.bg);
  if (t.page !== undefined) $('#pageLbl').textContent = t.page || 'This page';
}

window.claude.on('init', (d) => {
  settings = { ...settings, ...(d.settings || {}) };
  setMode(settings.aiMode === 'agent' ? 'agent' : 'chat', false);
  $('#model').value = ['default', 'opus', 'sonnet', 'haiku'].includes(settings.aiModel) ? settings.aiModel : 'default';
  renderPerm(); renderCtx();
  applyTheme(d.theme);
  if (!d.found) $('#hint').textContent = 'Claude Code wasn’t found. Install it from claude.com/code and sign in, then try again.';
});
window.claude.on('theme', applyTheme);
window.claude.on('event', onEvent);
window.claude.on('quick', (q) => {
  if (q === 'focus' || !q) { input.focus(); return; }
  if (busy) window.claude.stop();
  if (q === 'summarize') ask(SUMMARIZE, 'Summarize this page');
  else if (q.prompt) ask(q.prompt, q.label);
});
updateSend();
window.claude.ready();
