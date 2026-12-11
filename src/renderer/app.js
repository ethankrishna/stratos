'use strict';
const $ = (s) => document.querySelector(s);
const send = (c, ...a) => window.drift.send(c, ...a);
const ACCENTS = ['#8b7cf6', '#f2765a', '#3fb6a8', '#e5b94e', '#5aa0f2', '#e06bb3', '#7bc96f', '#ef4444', '#a3a3a3'];
// background gradients: [setting, label, swatch]
const GRADS = [
  ['off', 'None', 'var(--bg)'], ['soft', 'Soft (workspace color)', 'linear-gradient(135deg, var(--accent), var(--bg))'],
  ['aurora', 'Aurora', 'linear-gradient(135deg, #7c3aed, #06b6d4)'], ['sunset', 'Sunset', 'linear-gradient(135deg, #f97316, #db2777)'],
  ['ocean', 'Ocean', 'linear-gradient(135deg, #2563eb, #14b8a6)'], ['forest', 'Forest', 'linear-gradient(135deg, #16a34a, #0ea5e9)'],
  ['candy', 'Candy', 'linear-gradient(135deg, #ec4899, #8b5cf6)'],
];
const BGS = ['#141318', '#0b0b0d', '#101722', '#141a1c', '#1b1418', '#121a14', '#1e1b16', '#1c1c1f'];
const VIEWS = ['tabs', 'media', 'downloads', 'history'];
const X_SVG = '<svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"/></svg>';

let S = null;
let dragId = null;
let view = 'tabs';
let lastWs = null;
let lastBlocked = 0;
let seenDownloads = 0;
const selected = new Set(); // tabs picked with shift+click, to group

const el = (tag, cls, text) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
};
const hostOf = (u) => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return ''; } };
const fmt = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e4 ? `${Math.round(n / 1e3)}k` : n.toLocaleString());

function letter(t) {
  return el('span', 'letter', (hostOf(t.url) || t.title || '•')[0].toUpperCase());
}
function favicon(t) {
  if (t.loading) return el('span', 'spin');
  if (t.favicon) {
    const img = el('img', 'fav');
    img.src = t.favicon;
    img.onerror = () => img.replaceWith(letter(t));
    return img;
  }
  return letter(t);
}
function prettyUrl(u) {
  if (!u) return '';
  try {
    const x = new URL(u);
    if (!/^https?:$/.test(x.protocol)) return u;
    return x.hostname.replace(/^www\./, '') + (x.pathname === '/' ? '' : x.pathname) + x.search + x.hash;
  } catch { return u; }
}

// ------------------------------------------------------------------ render
function render() {
  if (!S) return;
  const ws = S.workspaces.find((w) => w.id === S.activeWs) || S.workspaces[0];
  const active = S.tabs.find((t) => t.id === S.activeId);
  const root = document.documentElement.style;
  root.setProperty('--accent', ws?.color || '#8b7cf6');
  root.setProperty('--bg', S.bg);
  document.body.dataset.grad = S.bgGradient || 'soft';

  const top = S.tabsLayout === 'top';
  applyLayoutMode(top);
  const collapsed = !top && !S.sidebar && !S.overlay;
  const cl = document.body.classList;
  cl.toggle('top', top);
  cl.toggle('drawer-open', top && !!S.topDrawer);
  if (top) { root.setProperty('--top-bar', `${S.topBar}px`); root.setProperty('--drawer-w', `${S.topDrawerW}px`); }
  cl.toggle('collapsed', collapsed);
  cl.toggle('peek', !top && !!S.overlay && !S.sidebar); // hover-expanded from the collapsed strip
  cl.toggle('right', S.sidebarRight);
  cl.toggle('hidden-mode', S.collapsedStyle === 'hidden');
  cl.toggle('no-winctl', !S.showWinControls);
  cl.toggle('close-always', S.closeButton === 'always');
  cl.toggle('private-active', !!S.privateActive);
  if (!collapsed) root.setProperty('--sidebar', `${S.sidebarWidth}px`);
  if (collapsed) { $('#shieldPanel').hidden = true; $('#themePanel').hidden = true; $('#extPanel').hidden = true; }

  // url bar
  const url = $('#url');
  if (document.activeElement !== url) url.value = prettyUrl(active?.url || '');
  $('#back').disabled = !S.canBack;
  $('#fwd').disabled = !S.canFwd;
  $('#reload').classList.toggle('loading', !!active?.loading);
  $('#loadbar').classList.toggle('on', !!active?.loading);
  $('#devBadge').hidden = !S.dev;
  $('#devBadge').textContent = S.dev === 'file' ? 'FILE' : 'DEV';
  $('#devBadge').title = S.dev ? `Local development: ${S.dev}` : '';

  // shields
  const up = S.shieldsUp || !S.host;
  const shield = $('#shield');
  shield.classList.toggle('off', !up);
  $('#shieldCount').textContent = S.blocked && up ? fmt(S.blocked) : '';
  if (S.blocked > lastBlocked && up) { shield.classList.remove('bump'); void shield.offsetWidth; shield.classList.add('bump'); }
  lastBlocked = S.blocked;
  $('#shieldPanel').classList.toggle('off', !up);
  $('#spHost').textContent = S.host || 'New Tab';
  $('#spState').textContent = !S.host ? 'Shields protect every site' : up ? 'Shields are UP' : 'Shields are DOWN for this site';
  $('#spToggle').checked = up;
  $('#spToggle').disabled = !S.host;
  $('#spPage').textContent = fmt(S.blocked);
  $('#spTotal').textContent = fmt(S.totalBlocked);
  const sel = $('#spSearch');
  if (!sel.options.length) for (const [k, name] of Object.entries(S.searchEngines)) sel.append(new Option(name, k));
  sel.value = S.search;
  $('#spLists').textContent = !S.engineReady ? 'Filter lists loading…'
    : S.listsUpdated ? `Lists updated ${new Date(S.listsUpdated).toLocaleDateString()}` : 'Filter lists active';

  // workspace
  { const ic = WSICONS.nameOf(ws?.icon); const w = $('#wsIcon'); if (w.dataset.icon !== ic) { w.dataset.icon = ic; w.innerHTML = WSICONS.svg(ic); } }
  const title = $('#wsTitle');
  if (title.contentEditable !== 'true') title.textContent = ws?.name || '';
  if (lastWs && lastWs !== S.activeWs) { const t = $('#tabs'); t.classList.remove('ws-in'); void t.offsetWidth; t.classList.add('ws-in'); }
  lastWs = S.activeWs;

  if (!dragId) {
    reconcile($('#essentials'), S.tabs.filter((x) => x.pinned), essNode, true);
    // the space Essentials take when shown (rows of 4: 48px tall, 6px apart), kept while collapsed
    { const rows = Math.ceil(S.tabs.filter((x) => x.pinned).length / 4); document.documentElement.style.setProperty('--ess-h', `${rows * 48 + Math.max(0, rows - 1) * 6}px`); }
    for (const id of [...selected]) if (!S.tabs.some((t) => t.id === id && !t.pinned && t.wsId === S.activeWs)) selected.delete(id);
    reconcileItems($('#tabs'), tabItems());
    renderSelBar();
  }
  renderPanes();
  renderSidePanel();
  $('#claudeBtn').classList.toggle('on', S.sidePanel?.id === 'claude');
  renderExtensions();
  renderWorkspaces();
  renderDownloads();
  renderTheme(ws);

  // badges
  const playing = S.tabs.some((t) => t.audible);
  $('#mediaBadge').classList.toggle('on', playing);
  $('#mediaBadge').classList.toggle('pulse', playing);
  const activeDl = S.downloads.filter((d) => d.state === 'progressing').length;
  $('#dlBadge').classList.toggle('on', activeDl > 0 || S.downloads.length > seenDownloads);
}

// Update tab/essential nodes in place (keyed by id) instead of rebuilding: cheaper, and
// lets new tabs animate in without every tab re-animating on each update.
const nodes = new Map();
function reconcile(box, list, make, pinned) {
  const keep = new Set(list.map((t) => `${pinned ? 'e' : 't'}${t.id}`));
  for (const n of [...box.children]) {
    if (!keep.has(n.dataset.key)) { nodes.delete(n.dataset.key); n.remove(); }
  }
  let prev = null;
  for (const t of list) {
    const key = `${pinned ? 'e' : 't'}${t.id}`;
    let n = nodes.get(key);
    const sig = JSON.stringify([t.title, t.favicon, t.loading, t.audible, t.muted, t.discarded, t.id === S.activeId, t.url, !!t.private]);
    if (!n) {
      n = make(t);
      n.dataset.key = key;
      n.dataset.sig = sig;
      if (S && box.childElementCount) n.classList.add('enter');
      n.addEventListener('animationend', () => n.classList.remove('enter'), { once: true });
      nodes.set(key, n);
    } else if (n.dataset.sig !== sig) {
      const fresh = make(t);
      fresh.dataset.key = key;
      fresh.dataset.sig = sig;
      n.replaceWith(fresh);
      nodes.set(key, fresh);
      n = fresh;
    }
    const want = prev ? prev.nextSibling : box.firstChild;
    if (want !== n) box.insertBefore(n, want);
    prev = n;
  }
}

function tabEvents(node, t) {
  node.dataset.id = t.id;
  node.title = `${t.title}\n${t.url}${t.discarded ? '\n(unloaded to save memory — click to reload)' : ''}`;
  node.addEventListener('mousedown', (e) => {
    if (e.button !== 0 || e.target.closest('.close, .unsplit')) return;
    if (e.shiftKey && !t.pinned) { e.preventDefault(); toggleSelect(t.id); return; } // shift+click: pick tabs to group
    if (selected.size) { selected.clear(); render(); }
    send('activate', t.id);
  });
  node.addEventListener('auxclick', (e) => { if (e.button === 1) closeTab(node, t.id); });
  node.addEventListener('contextmenu', (e) => { e.preventDefault(); send('tabMenu', t.id); });
  node.draggable = true;
  node.addEventListener('dragstart', (e) => {
    dragId = t.id;
    e.dataTransfer.effectAllowed = 'move';
    node.classList.add('dragging');
    $('#essentials').classList.add('drop-target');
  });
  node.addEventListener('dragend', endDrag);
}
function closeTab(node, id) {
  if (node.classList.contains('ess')) return send('close', id); // an Essential stays: it's only unloaded
  node.classList.add('leave');
  setTimeout(() => send('close', id), 160);
}
function essNode(t) {
  const n = el('div', `ess${t.id === S.activeId ? ' active' : ''}${t.discarded ? ' zzz' : ''}`);
  // Its name in the bookmarks-bar layout: the saved title, or the site's name for a bare address.
  let name = t.pinTitle || t.title || '';
  if (!name || /^[a-z]+:\/\//i.test(name)) { try { name = new URL(name || t.url).hostname.replace(/^www\./, ''); } catch { name = name || 'Untitled'; } }
  n.append(favicon(t), el('span', 'etitle', name));
  n.title = name;
  if (t.audible) n.append(el('i', 'dotplay'));
  tabEvents(n, t);
  return n;
}
function tabNode(t) {
  const n = el('div', `tab${t.id === S.activeId ? ' active' : ''}${t.discarded ? ' zzz' : ''}${selected.has(t.id) ? ' sel' : ''}${t.private ? ' private' : ''}`);
  n.append(favicon(t), el('span', 'title', t.title || 'Untitled'));
  if (t.private) {
    const m = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    m.setAttribute('viewBox', '0 0 24 24'); m.setAttribute('class', 'pmask');
    m.innerHTML = '<title>Private</title><path d="M3 11c2-1 5-1.5 9-1.5s7 .5 9 1.5M5 11l1.5-5.5h11L19 11M7.5 17.5a2.5 2.5 0 1 0 0-.01M16.5 17.5a2.5 2.5 0 1 0 0-.01M10 17h4"/>';
    n.insertBefore(m, n.children[1]);
  }
  if (t.audible || t.muted) n.append(el('span', 'audio', t.muted ? '🔇' : '🔊'));
  const close = el('button', 'close');
  close.innerHTML = X_SVG;
  close.title = 'Close (Ctrl+W)';
  close.addEventListener('click', (e) => { e.stopPropagation(); closeTab(n, t.id); });
  n.append(close);
  tabEvents(n, t);
  return n;
}

// The tab list: group headers, split pairs (two tabs side by side) and single tabs.
function tabItems() {
  const list = S.tabs.filter((x) => !x.pinned && x.wsId === S.activeWs);
  const byId = new Map(S.tabs.map((t) => [t.id, t]));
  const out = [];
  const seen = new Set();
  const skip = new Set();
  for (const t of list) {
    if (skip.has(t.id)) continue;
    const g = t.groupId ? S.groups.find((x) => x.id === t.groupId) : null;
    if (g && !seen.has(g.id)) {
      seen.add(g.id);
      out.push({ key: `g${g.id}`, kind: 'group', g, n: list.filter((x) => x.groupId === g.id).length });
    }
    const m = t.splitWith != null ? byId.get(t.splitWith) : null;
    if (m) skip.add(m.id);
    if (g?.collapsed && t.id !== S.activeId && m?.id !== S.activeId) continue;
    out.push(m ? { key: `s${t.id}-${m.id}`, kind: 'split', a: t, b: m, g } : { key: `t${t.id}`, kind: 'tab', t, g });
  }
  return out;
}
const tabSig = (t) => [t.title, t.favicon, t.loading, t.audible, t.muted, t.discarded, t.id === S.activeId, t.url, selected.has(t.id), !!t.private];
function itemSig(it) {
  if (it.kind === 'group') return JSON.stringify(['g', it.g.name, it.g.color, it.g.collapsed, it.n]);
  if (it.kind === 'split') return JSON.stringify(['s', tabSig(it.a), tabSig(it.b), it.g?.color]);
  return JSON.stringify(['t', tabSig(it.t), it.g?.color]);
}
function makeItem(it) {
  if (it.kind === 'group') return groupNode(it.g, it.n);
  const n = it.kind === 'split' ? splitNode(it.a, it.b) : tabNode(it.t);
  if (it.g) { n.classList.add('in-group'); n.style.setProperty('--g', it.g.color); }
  return n;
}
function reconcileItems(box, items) {
  const keep = new Set(items.map((i) => i.key));
  for (const n of [...box.children]) if (!keep.has(n.dataset.key)) { nodes.delete(n.dataset.key); n.remove(); }
  let prev = null;
  for (const it of items) {
    let n = nodes.get(it.key);
    const sig = itemSig(it);
    if (!n || n.dataset.sig !== sig) {
      const fresh = makeItem(it);
      fresh.dataset.key = it.key;
      fresh.dataset.sig = sig;
      if (!n && S && box.childElementCount) { fresh.classList.add('enter'); fresh.addEventListener('animationend', () => fresh.classList.remove('enter'), { once: true }); }
      if (n) n.replaceWith(fresh);
      nodes.set(it.key, fresh);
      n = fresh;
    }
    const want = prev ? prev.nextSibling : box.firstChild;
    if (want !== n) box.insertBefore(n, want);
    prev = n;
  }
}
function groupNode(g, count) {
  const n = el('div', `ghead${g.collapsed ? ' collapsed' : ''}`);
  n.dataset.gid = g.id;
  n.style.setProperty('--g', g.color);
  const name = el('span', 'gname', g.name);
  const caret = el('span', 'gcaret');
  caret.innerHTML = '<svg viewBox="0 0 24 24"><path d="M9 6l6 6-6 6"/></svg>';
  n.append(caret, name, el('span', 'gcount', String(count)));
  n.title = `${g.name}: ${count} tab${count === 1 ? '' : 's'}. Click to ${g.collapsed ? 'expand' : 'collapse'}, right-click for more`;
  n.addEventListener('click', () => { if (name.contentEditable !== 'true') send('groupToggle', g.id); });
  n.addEventListener('dblclick', (e) => { e.preventDefault(); renameGroup(g.id); });
  n.addEventListener('contextmenu', (e) => { e.preventDefault(); send('groupMenu', g.id); });
  return n;
}
function renameGroup(gid) {
  const n = document.querySelector(`.ghead[data-gid="${gid}"] .gname`);
  if (!n) return;
  n.contentEditable = 'true';
  n.focus();
  document.getSelection().selectAllChildren(n);
  const done = (save) => {
    if (n.contentEditable !== 'true') return;
    n.contentEditable = 'false';
    if (save) send('groupRename', { id: gid, name: n.textContent });
    else render();
  };
  n.onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); done(true); } if (e.key === 'Escape') done(false); e.stopPropagation(); };
  n.onblur = () => done(true);
}
function splitNode(a, b) {
  const n = el('div', `tab split${a.id === S.activeId || b.id === S.activeId ? ' active' : ''}`);
  for (const t of [a, b]) {
    const h = el('div', `half${t.id === S.activeId ? ' on' : ''}${selected.has(t.id) ? ' sel' : ''}`);
    h.append(favicon(t), el('span', 'title', t.title || 'Untitled'));
    tabEvents(h, t);
    n.append(h);
  }
  const un = el('button', 'unsplit');
  un.innerHTML = '<svg viewBox="0 0 24 24"><path d="M4 5h7v14H4zM13 5h7v14h-7z"/></svg>';
  un.title = 'Separate these tabs';
  un.addEventListener('click', (e) => { e.stopPropagation(); send('unsplit', S.activeId === b.id ? b.id : a.id); });
  n.append(un);
  return n;
}
function toggleSelect(id) {
  if (selected.has(id)) selected.delete(id); else selected.add(id);
  if (selected.size === 1 && !selected.has(S.activeId) && S.tabs.find((t) => t.id === S.activeId && !t.pinned && t.wsId === S.activeWs)) selected.add(S.activeId);
  render();
}
function renderSelBar() {
  let bar = $('#selbar');
  if (!bar) {
    bar = el('div', 'selbar');
    bar.id = 'selbar';
    const go = el('button', 'sel-go');
    go.addEventListener('click', () => { const ids = [...selected]; selected.clear(); send('group', { ids, name: '' }); render(); });
    const x = el('button', 'sel-x');
    x.innerHTML = X_SVG;
    x.title = 'Cancel (Esc)';
    x.addEventListener('click', () => { selected.clear(); render(); });
    bar.append(go, x);
    document.body.append(bar);
  }
  bar.classList.toggle('on', selected.size >= 2);
  bar.querySelector('.sel-go').textContent = `Group ${selected.size} tabs`;
}
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && selected.size) { selected.clear(); render(); }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'g' && selected.size >= 1) { e.preventDefault(); $('#selbar .sel-go').click(); }
});
window.drift.on('group-rename', (gid) => setTimeout(() => renameGroup(gid), 60));

// Extension side panel: its header (icon, name, reload, close) above the docked panel.
const CLAUDE_ICON = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="#c4b8ff" stroke-width="2.4" stroke-linecap="round"><path d="M12 2.5v5M12 16.5v5M2.5 12h5M16.5 12h5M5.3 5.3l3.5 3.5M15.2 15.2l3.5 3.5M5.3 18.7l3.5-3.5M15.2 8.8l3.5-3.5"/></svg>')}`;
function renderSidePanel() {
  let h = $('#sideHead');
  const sp = S.sidePanel;
  if (!sp || !sp.rect) { if (h) h.remove(); return; }
  if (!h) {
    h = el('div', 'pane-head on side-head'); h.id = 'sideHead';
    const img = new Image(); img.className = 'sicon';
    img.onerror = () => { img.style.visibility = 'hidden'; };
    img.onload = () => { img.style.visibility = ''; };
    const name = el('span', 'title');
    const re = el('button', 'pbtn'); re.title = 'Reload';
    re.innerHTML = '<svg viewBox="0 0 24 24"><path d="M20 12a8 8 0 1 1-2.3-5.7M20 4v5h-5"/></svg>';
    re.addEventListener('click', () => send('reloadSidePanel'));
    const x = el('button', 'pbtn'); x.title = 'Close side panel'; x.innerHTML = X_SVG;
    x.addEventListener('click', () => send('closeSidePanel'));
    h.append(img, name, re, x);
    document.body.append(h);
  }
  const r = sp.rect;
  Object.assign(h.style, { left: `${r.x}px`, top: `${r.y}px`, width: `${r.w}px`, height: `${r.h}px` });
  const img = h.querySelector('.sicon');
  const isClaude = sp.id === 'claude';
  h.classList.toggle('claude', isClaude);
  // Claude is Stratos' own panel: its spark instead of an extension icon, "new chat" instead of reload.
  const src = isClaude ? CLAUDE_ICON : `crx://extension-icon/${sp.id}/32/2?tabId=-1&partition=_self`;
  if (img.getAttribute('src') !== src) img.src = src;
  h.querySelector('.title').textContent = sp.name;
  const re = h.querySelector('.pbtn');
  re.title = isClaude ? 'New conversation' : 'Reload';
}

// Split view: a slim header over each half, with "make this tab full size" and close.
function renderPanes() {
  let box = $('#panes');
  if (!box) { box = el('div'); box.id = 'panes'; document.body.append(box); }
  const sig = JSON.stringify([S.panes, S.activeId, S.panes.map((p) => { const t = S.tabs.find((x) => x.id === p.id); return t && [t.title, t.favicon, t.loading]; })]);
  if (box.dataset.sig === sig) return;
  box.dataset.sig = sig;
  box.replaceChildren();
  for (const p of S.panes || []) {
    const t = S.tabs.find((x) => x.id === p.id);
    if (!t) continue;
    const h = el('div', `pane-head${p.id === S.activeId ? ' on' : ''}`);
    Object.assign(h.style, { left: `${p.x}px`, top: `${p.y}px`, width: `${p.w}px`, height: `${p.h}px` });
    h.append(favicon(t), el('span', 'title', t.title || 'Untitled'));
    const full = el('button', 'pbtn');
    full.innerHTML = '<svg viewBox="0 0 24 24"><path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/></svg>';
    full.title = 'Make this tab full size';
    full.addEventListener('click', (e) => { e.stopPropagation(); send('unsplit', t.id); });
    const x = el('button', 'pbtn');
    x.innerHTML = X_SVG;
    x.title = 'Close this tab';
    x.addEventListener('click', (e) => { e.stopPropagation(); send('close', t.id); });
    h.append(full, x);
    h.addEventListener('mousedown', () => send('paneFocus', t.id));
    box.append(h);
  }
}

// ------------------------------------------------------------------ tabs on top
// The same controls, moved into two rows above the page and a drawer on the left (for the
// panels, media, downloads and history); moved back when the sidebar layout returns.
let layoutTop = false;
const homes = new Map();
const TOP_PARTS = [
  ['.winctl', 'r1'], ['#essentials', 'r3'], ['#tabs', 'r1'], ['#newtab', 'r1'], ['#newPrivate', 'r1'],
  ['.nav', 'r2'], ['.urlwrap', 'r2'], ['#extActions', 'r2'], ['#switcher', 'r2'], ['.bottombar', 'r2'],
  ['#shieldPanel', 'drawer'], ['#extPanel', 'drawer'], ['#themePanel', 'drawer'], ['#findbar', 'drawer'], ['#emojiPanel', 'drawer'],
  ['.view[data-view="media"]', 'drawer'], ['.view[data-view="downloads"]', 'drawer'], ['.view[data-view="history"]', 'drawer'],
];
function applyLayoutMode(top) {
  if (top === layoutTop) return;
  layoutTop = top;
  let bar = $('#topbar2');
  if (!bar) {
    bar = el('div'); bar.id = 'topbar2';
    const r1 = el('div', 'trow r1');
    const r2 = el('div', 'trow r2');
    const r3 = el('div', 'trow r3');
    const drawer = el('div', 'tdrawer');
    bar.append(r1, r2, r3, drawer);
    document.body.prepend(bar);
  }
  for (const [sel, slot] of TOP_PARTS) {
    const n = document.querySelector(sel);
    if (!n) continue;
    if (top) {
      if (!homes.has(sel)) { const mark = document.createComment(sel); n.before(mark); homes.set(sel, mark); }
      bar.querySelector(slot === 'drawer' ? '.tdrawer' : `.${slot}`).append(n);
    } else if (homes.has(sel)) {
      homes.get(sel).replaceWith(n);
      homes.delete(sel);
    }
  }
  if (!top) go('tabs');
}
// In the top layout, opening a panel or a view opens the drawer; closing the last one shuts it.
function syncDrawer() {
  if (!layoutTop || !S) return;
  const open = !$('#shieldPanel').hidden || !$('#extPanel').hidden || !$('#themePanel').hidden || !$('#findbar').hidden || !$('#emojiPanel').hidden || view !== 'tabs';
  if (open !== !!S.topDrawer) send('drawer', open);
}
new MutationObserver(syncDrawer).observe(document.body, { subtree: true, attributes: true, attributeFilter: ['hidden'] });

function renderWorkspaces() {
  const box = $('#wslist');
  const sig = JSON.stringify([S.workspaces, S.activeWs]);
  if (box.dataset.sig === sig) return;
  box.dataset.sig = sig;
  box.replaceChildren();
  for (const w of S.workspaces) {
    const b = el('button', `ws${w.id === S.activeWs ? ' active' : ''}`);
    b.innerHTML = WSICONS.svg(w.icon);
    b.style.setProperty('--c', w.color);
    b.title = w.name;
    b.addEventListener('click', () => send('switchWs', w.id));
    b.addEventListener('contextmenu', (e) => { e.preventDefault(); send('wsMenu', w.id); });
    box.append(b);
  }
}

// ------------------------------------------------------------------ theme panel
function swatchRow(box, colors, current, onPick) {
  box.replaceChildren();
  const cur = (current || '').toLowerCase();
  for (const c of colors) {
    const b = el('button', `sw${c === cur ? ' on' : ''}`);
    b.style.setProperty('--c', c);
    b.title = c;
    b.addEventListener('click', () => onPick(c));
    box.append(b);
  }
  const custom = el('label', `sw custom${colors.includes(cur) ? '' : ' on'}`);
  custom.title = 'Pick any color';
  const input = el('input');
  input.type = 'color';
  input.value = cur || '#888888';
  input.addEventListener('input', () => onPick(input.value));
  custom.append(input);
  box.append(custom);
}
function renderTheme(ws) {
  if ($('#themePanel').hidden || document.activeElement?.type === 'color') return;
  swatchRow($('#accentSwatches'), ACCENTS, ws?.color, (c) => send('updateWs', { id: S.activeWs, color: c }));
  swatchRow($('#bgSwatches'), BGS, S.bg, (c) => send('set', 'bg', c));
  { const box = $('#gradSwatches'); const sig = S.bgGradient + S.bg;
    if (box.dataset.sig !== sig) {
      box.dataset.sig = sig; box.replaceChildren();
      for (const [k, label, bg] of GRADS) {
        const b = el('button', `gsw${(S.bgGradient || 'soft') === k ? ' on' : ''}`);
        b.style.background = bg; b.title = label;
        b.addEventListener('click', () => send('set', 'bgGradient', k));
        box.append(b);
      }
    } }
  $('#tpDark').checked = S.darkMode;
}

// ------------------------------------------------------------------ views: switcher
function go(name) {
  if (!VIEWS.includes(name)) return;
  if (layoutTop && name === view && name !== 'tabs') name = 'tabs'; // top layout: a second click closes the drawer
  const from = VIEWS.indexOf(view);
  const to = VIEWS.indexOf(name);
  view = name;
  document.querySelectorAll('.view').forEach((v) => {
    const i = VIEWS.indexOf(v.dataset.view);
    v.classList.toggle('on', i === to);
    v.classList.toggle('left', i < to);
  });
  document.querySelectorAll('.switcher button').forEach((b) => b.classList.toggle('on', b.dataset.go === name));
  $('.switcher .pill').style.transform = `translateX(${to * 100}%)`;
  if (name === 'history') { send('history', $('#histSearch').value); }
  if (name === 'media') pollMedia();
  if (name === 'downloads') { seenDownloads = S?.downloads.length || 0; render(); }
  void from;
  syncDrawer();
}
document.querySelectorAll('.switcher button').forEach((b) => b.addEventListener('click', () => go(b.dataset.go)));

// media
let mediaTimer = null;
function pollMedia() {
  clearTimeout(mediaTimer);
  if (view !== 'media') return;
  send('media');
  mediaTimer = setTimeout(pollMedia, 1500);
}
const ICON = {
  play: '<svg viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg>',
  pause: '<svg viewBox="0 0 24 24"><path d="M7 5h4v14H7zM13 5h4v14h-4z"/></svg>',
  back: '<svg viewBox="0 0 24 24"><path d="M11 17l-5-5 5-5M18 17l-5-5 5-5"/></svg>',
  fwd: '<svg viewBox="0 0 24 24"><path d="M13 17l5-5-5-5M6 17l5-5-5-5"/></svg>',
  next: '<svg viewBox="0 0 24 24"><path d="M6 5l9 7-9 7zM18 5v14"/></svg>',
  vol: '<svg viewBox="0 0 24 24"><path d="M11 5L6 9H3v6h3l5 4zM16 9a4 4 0 0 1 0 6"/></svg>',
  mute: '<svg viewBox="0 0 24 24"><path d="M11 5L6 9H3v6h3l5 4zM22 9l-6 6M16 9l6 6"/></svg>',
};
const mmss = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
window.drift.on('media', (items) => {
  const box = $('#mediaList');
  const sig = JSON.stringify(items.map((m) => [m.id, m.title, m.tabTitle, m.art, m.paused, m.muted]));
  if (box.dataset.sig === sig) {
    // just move the progress bars
    for (const m of items) { const b = box.querySelector(`[data-mid="${m.id}"] .bar i`); if (b && m.duration) b.style.width = `${(m.time / m.duration) * 100}%`; }
    return;
  }
  box.dataset.sig = sig;
  box.replaceChildren();
  if (!items.length) { box.append(el('div', 'empty', 'Nothing playing.\nPlay a video or song in any tab and it shows up here.')); return; }
  for (const m of items) {
    const card = el('div', `media${m.paused ? '' : ' playing'}`);
    card.dataset.mid = m.id;
    const top = el('div', 'top');
    const art = m.art ? Object.assign(el('img', 'art'), { src: m.art }) : el('div', 'art', '♪');
    const meta = el('div', 'meta');
    meta.append(el('b', '', m.title || m.tabTitle));
    const sub = el('small');
    if (m.favicon) sub.append(Object.assign(el('img'), { src: m.favicon }));
    if (!m.paused) { const eq = el('span', 'eq'); eq.innerHTML = '<i></i><i></i><i></i>'; sub.append(eq); }
    sub.append(document.createTextNode(m.artist || m.host));
    meta.append(sub);
    top.append(art, meta);
    top.title = 'Go to tab';
    top.addEventListener('click', () => { send('activate', m.id); go('tabs'); });
    const bar = el('div', 'bar');
    bar.innerHTML = `<i style="width:${m.duration ? (m.time / m.duration) * 100 : 0}%"></i>`;
    bar.title = m.duration ? `${mmss(m.time)} / ${mmss(m.duration)}` : '';
    const controls = el('div', 'controls');
    const btn = (html, title, fn, cls = 'icon') => { const b = el('button', cls); b.innerHTML = html; b.title = title; b.addEventListener('click', fn); return b; };
    controls.append(
      btn(m.muted ? ICON.mute : ICON.vol, m.muted ? 'Unmute' : 'Mute', () => { send('mediaMute', m.id); setTimeout(() => send('media'), 100); }),
      btn(ICON.back, 'Back 10s', () => send('media', { id: m.id, do: 'back' })),
      btn(m.paused ? ICON.play : ICON.pause, m.paused ? 'Play' : 'Pause', () => send('media', { id: m.id, do: 'toggle' }), 'play'),
      btn(ICON.fwd, 'Forward 10s', () => send('media', { id: m.id, do: 'forward' })),
      btn(ICON.next, 'Next', () => send('media', { id: m.id, do: 'next' })),
    );
    card.append(top, bar, controls);
    box.append(card);
  }
});

// downloads
function renderDownloads() {
  const box = $('#dlList');
  const sig = JSON.stringify(S.downloads);
  if (box.dataset.sig === sig) return;
  box.dataset.sig = sig;
  box.replaceChildren();
  if (!S.downloads.length) { box.append(el('div', 'empty', 'No downloads yet.\nFiles save to your Downloads folder.')); return; }
  for (const d of S.downloads) {
    const n = el('div', 'row');
    const pct = d.total ? Math.round((d.received / d.total) * 100) : null;
    const status = d.state === 'progressing' ? (pct != null ? `${pct}% · ${(d.received / 1e6).toFixed(1)} of ${(d.total / 1e6).toFixed(1)} MB` : 'Downloading…')
      : d.state === 'completed' ? `Done · ${(d.total / 1e6).toFixed(1)} MB` : d.state === 'interrupted' ? 'Failed' : d.state;
    const txt = el('div', 'txt');
    txt.append(el('b', '', d.name), el('small', '', status));
    if (d.state === 'progressing') { const bar = el('div', 'bar'); bar.innerHTML = `<i style="width:${pct || 0}%"></i>`; txt.append(bar); }
    n.append(el('span', '', d.state === 'completed' ? '📄' : '⬇️'), txt);
    n.title = 'Click to open · right-click to show in folder';
    n.addEventListener('click', () => send('openDownload', d.id));
    n.addEventListener('contextmenu', (e) => { e.preventDefault(); send('showDownload', d.id); });
    box.append(n);
  }
}
$('#dlClear').addEventListener('click', () => send('clearDownloads'));

// history
function dayLabel(t) {
  const d = new Date(t);
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const diff = Math.floor((today - new Date(d).setHours(0, 0, 0, 0)) / 864e5);
  return diff === 0 ? 'Today' : diff === 1 ? 'Yesterday' : d.toLocaleDateString([], { weekday: 'long', month: 'short', day: 'numeric' });
}
window.drift.on('history', (items) => {
  const box = $('#histList');
  box.replaceChildren();
  if (!items.length) { box.append(el('div', 'empty', $('#histSearch').value ? 'No matches.' : 'No history yet.')); return; }
  let day = null;
  items.forEach((h, i) => {
    const label = dayLabel(h.time);
    if (label !== day) { box.append(el('div', 'day', label)); day = label; }
    const n = el('div', 'row');
    if (i < 12) { n.classList.add('enter'); n.style.animationDelay = `${i * 18}ms`; }
    const txt = el('div', 'txt');
    txt.append(el('b', '', h.title || h.url), el('small', '', `${new Date(h.time).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })} · ${hostOf(h.url)}`));
    const x = el('button', 'x');
    x.innerHTML = X_SVG;
    x.title = 'Remove from history';
    x.addEventListener('click', (e) => { e.stopPropagation(); send('historyRemove', h.url); });
    n.append(favicon({ favicon: h.favicon, url: h.url, title: h.title }), txt, x);
    n.title = h.url;
    n.addEventListener('click', () => { send('historyOpen', h.url); });
    box.append(n);
  });
});
let histTimer = null;
$('#histSearch').addEventListener('input', () => { clearTimeout(histTimer); histTimer = setTimeout(() => send('history', $('#histSearch').value), 120); });
$('#histClear').addEventListener('click', () => { if (confirm('Clear all browsing history?')) send('historyClear'); });
window.drift.on('history-changed', () => { if (view === 'history') send('history', $('#histSearch').value); });

// ------------------------------------------------------------------ drag & drop
function clearMarks() {
  document.querySelectorAll('.drop-before,.drop-after,.drop-split,.drop-join').forEach((n) => n.classList.remove('drop-before', 'drop-after', 'drop-split', 'drop-join'));
}
function endDrag() {
  dragId = null;
  clearMarks();
  document.querySelectorAll('.dragging').forEach((n) => n.classList.remove('dragging'));
  $('#essentials').classList.remove('drop-target');
  render();
}
// Dropping a tab on the middle of another puts the two side by side (split view); near its
// edges it moves the tab before/after it (joining that tab's group). Onto a group's header:
// joins the group.
function dropZone(e, target) {
  const r = target.getBoundingClientRect();
  const horiz = layoutTop;
  const f = horiz ? (e.clientX - r.left) / r.width : (e.clientY - r.top) / r.height;
  if (target.classList.contains('ghead')) return 'join';
  if (f > 0.3 && f < 0.7 && !target.classList.contains('ess') && Number(target.dataset.id) !== dragId) return 'split';
  return f >= 0.5 ? 'after' : 'before';
}
for (const [sel, pinned] of [['#tabs', false], ['#essentials', true]]) {
  const box = $(sel);
  box.addEventListener('dragover', (e) => {
    if (dragId == null) return;
    e.preventDefault();
    clearMarks();
    const target = e.target.closest('[data-id], .ghead');
    if (target && !pinned) target.classList.add(`drop-${dropZone(e, target)}`);
  });
  box.addEventListener('drop', (e) => {
    if (dragId == null) return;
    e.preventDefault();
    const target = e.target.closest('[data-id], .ghead');
    if (target && !pinned) {
      const zone = dropZone(e, target);
      if (zone === 'split') { send('split', { a: dragId, b: Number(target.dataset.id) }); endDrag(); return; }
      if (zone === 'join') {
        const first = S.tabs.find((t) => t.groupId === target.dataset.gid && t.id !== dragId);
        if (first) send('reorder', { id: dragId, targetId: first.id, after: false, pinned: false });
        endDrag(); return;
      }
    }
    let after = true;
    if (target) {
      const r = target.getBoundingClientRect();
      after = pinned || layoutTop ? e.clientX > r.left + r.width / 2 : e.clientY > r.top + r.height / 2;
    }
    const targetId = target?.dataset.id ? Number(target.dataset.id) : null;
    if (targetId !== dragId) send('reorder', { id: dragId, targetId, after, pinned });
    endDrag();
  });
}

// ------------------------------------------------------------------ url bar
const url = $('#url');
url.addEventListener('focus', () => {
  const active = S?.tabs.find((t) => t.id === S.activeId);
  url.value = active?.url || '';
  requestAnimationFrame(() => url.select());
});
url.addEventListener('blur', render);
url.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && url.value.trim()) { send('navigate', url.value); url.blur(); }
  if (e.key === 'Escape') { url.blur(); send('focusPage'); }
});

// ------------------------------------------------------------------ buttons
document.querySelectorAll('[data-win]').forEach((b) => b.addEventListener('click', () => send('win', b.dataset.win)));
$('#back').addEventListener('click', () => send('back'));
$('#fwd').addEventListener('click', () => send('forward'));
$('#reload').addEventListener('click', () => send('reload'));
$('#newtab').addEventListener('click', () => send('newTab'));
$('#newPrivate').addEventListener('click', () => send('newPrivate'));
$('#addWs').addEventListener('click', () => send('addWs'));
$('#settingsBtn').addEventListener('click', () => send('openSettings'));
$('#claudeBtn').addEventListener('click', () => send('toggleClaude'));
$('#shield').addEventListener('click', () => { $('#shieldPanel').hidden = !$('#shieldPanel').hidden; $('#themePanel').hidden = true; $('#extPanel').hidden = true; });
$('#themeBtn').addEventListener('click', () => { $('#themePanel').hidden = !$('#themePanel').hidden; $('#shieldPanel').hidden = true; $('#extPanel').hidden = true; render(); });

// ---------------------------------------------------------------- extensions
// One puzzle button instead of a row of squeezed icons. The dropdown lists every extension;
// clicking one runs it the way Chrome would: its popup, its side panel, or its click handler.
const ext = { actions: [], activeTabId: -1 };
const SIDE_ICON = '<svg class="eside" viewBox="0 0 24 24"><rect x="4" y="5" width="16" height="14" rx="2.5"/><path d="M14 5v14"/></svg>';
let extWanted = false; // the puzzle was clicked in the collapsed strip: open once expanded
function renderExtensions() {
  const btn = $('#extActions');
  btn.hidden = !ext.actions.length;
  if (!ext.actions.length) $('#extPanel').hidden = true;
  if (extWanted && !document.body.classList.contains('collapsed')) { extWanted = false; $('#extPanel').hidden = false; }
  btn.classList.toggle('on', !$('#extPanel').hidden);
  const list = $('#extList');
  // Rebuild only when something shown changed (render() runs on every state update).
  const sig = JSON.stringify([ext.actions.map((a) => [a.id, a.title, a.iconModified, a.tabs?.[ext.activeTabId]?.text ?? a.text]), ext.activeTabId, S?.extSide]);
  if (list.dataset.sig === sig) return;
  list.dataset.sig = sig;
  list.replaceChildren();
  const side = new Set(S?.extSide || []);
  for (const a of ext.actions) {
    const row = el('button', 'ext-row');
    const name = a.title || a.name || 'Extension';
    const q = new URLSearchParams({ tabId: String(ext.activeTabId), partition: '_self' });
    if (a.iconModified) q.append('t', a.iconModified);
    const img = new Image();
    img.src = `crx://extension-icon/${a.id}/32/2?${q}`;
    img.onerror = () => { const l = el('span', 'eletter', name.charAt(0).toUpperCase()); img.replaceWith(l); };
    const label = el('span', null, name);
    row.append(img, label);
    const text = a.tabs?.[ext.activeTabId]?.text ?? a.text;
    if (text) row.append(el('b', 'ebadge', text));
    if (side.has(a.id)) row.insertAdjacentHTML('beforeend', SIDE_ICON);
    row.title = name;
    const fire = (type) => {
      $('#extPanel').hidden = true;
      renderExtensions();
      const r = btn.getBoundingClientRect();
      window.browserAction?.activate('_self', { eventType: type, extensionId: a.id, tabId: ext.activeTabId, alignment: 'bottom left', anchorRect: { x: r.left, y: r.top, width: r.width, height: r.height } });
    };
    row.addEventListener('click', () => fire('click'));
    row.addEventListener('contextmenu', (e) => { e.preventDefault(); fire('contextmenu'); });
    list.append(row);
  }
}
if (window.browserAction) {
  window.browserAction.addEventListener('update', (st) => {
    ext.actions = (st.actions || []).slice().sort((x, y) => (x.title || '').localeCompare(y.title || ''));
    ext.activeTabId = st.activeTabId ?? -1;
    renderExtensions();
  });
  window.browserAction.addObserver('_self');
  window.browserAction.getState('_self');
}
$('#extActions').addEventListener('click', () => {
  if (document.body.classList.contains('collapsed')) { extWanted = true; send('peek'); return; }
  $('#extPanel').hidden = !$('#extPanel').hidden;
  $('#shieldPanel').hidden = true; $('#themePanel').hidden = true;
  if (!$('#extPanel').hidden) window.browserAction?.getState('_self');
  renderExtensions();
});
$('#extManage').addEventListener('click', () => { $('#extPanel').hidden = true; renderExtensions(); send('openSettings', 'extensions'); });
$('#extStore').addEventListener('click', () => { $('#extPanel').hidden = true; renderExtensions(); send('openWebStore'); });
$('#tpDark').addEventListener('change', (e) => send('set', 'darkMode', e.target.checked));
$('#tpAll').addEventListener('click', () => { $('#themePanel').hidden = true; send('openSettings'); });
$('#spToggle').addEventListener('change', () => send('toggleShields'));
$('#spSearch').addEventListener('change', (e) => send('setSearch', e.target.value));
$('#spUpdate').addEventListener('click', () => { $('#spLists').textContent = 'Updating…'; send('updateLists'); });
$('#tabs').addEventListener('dblclick', (e) => { if (!e.target.closest('[data-id]')) send('newTab'); });

// workspace rename / icon
const wsTitle = $('#wsTitle');
function startRename() {
  wsTitle.contentEditable = 'true';
  wsTitle.focus();
  document.getSelection().selectAllChildren(wsTitle);
}
function finishRename(save) {
  if (wsTitle.contentEditable !== 'true') return;
  wsTitle.contentEditable = 'false';
  if (save) send('updateWs', { id: S.activeWs, name: wsTitle.textContent });
  render();
}
wsTitle.addEventListener('dblclick', startRename);
wsTitle.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { e.preventDefault(); finishRename(true); }
  if (e.key === 'Escape') finishRename(false);
});
wsTitle.addEventListener('blur', () => finishRename(true));
// Workspace icon: a line icon from a small set (wsicons.js), picked from a grid.
function pickWsIcon(name) {
  send('updateWs', { id: S.activeWs, icon: name });
  $('#emojiPanel').hidden = true;
}
for (const name of WSICONS.NAMES) {
  const b = el('button');
  b.innerHTML = WSICONS.svg(name);
  b.title = WSICONS.label(name);
  b.dataset.icon = name;
  b.addEventListener('click', () => pickWsIcon(name));
  $('#emojiGrid').append(b);
}
$('#wsIcon').title = 'Change workspace icon';
$('#wsIcon').addEventListener('click', () => {
  const p = $('#emojiPanel');
  p.hidden = !p.hidden;
  if (!p.hidden) {
    const cur = WSICONS.nameOf(S.workspaces.find((w) => w.id === S.activeWs)?.icon);
    for (const b of $('#emojiGrid').children) b.classList.toggle('on', b.dataset.icon === cur);
  }
});
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('#emojiPanel').hidden) $('#emojiPanel').hidden = true; });

// find in page
const findInput = $('#findInput');
function openFind() { $('#findbar').hidden = false; findInput.focus(); findInput.select(); }
function closeFind() { $('#findbar').hidden = true; $('#findCount').textContent = ''; send('stopFind'); send('focusPage'); }
findInput.addEventListener('input', () => {
  if (findInput.value) send('find', findInput.value, {}); else { send('stopFind'); $('#findCount').textContent = ''; }
});
findInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && findInput.value) send('find', findInput.value, { findNext: true, forward: !e.shiftKey });
  if (e.key === 'Escape') closeFind();
});
$('#findNext').addEventListener('click', () => findInput.value && send('find', findInput.value, { findNext: true, forward: true }));
$('#findPrev').addEventListener('click', () => findInput.value && send('find', findInput.value, { findNext: true, forward: false }));
$('#findClose').addEventListener('click', closeFind);

// ------------------------------------------------------------------ hover to expand
// The page moves over to make room, so the sidebar never covers it. Leaving the
// sidebar card (onto the page or the margin) collapses it again.
let hoverTimer = null;
function wantExpand() {
  if (!S || layoutTop || S.sidebar || !S.hoverExpand || S.overlay || hoverTimer) return;
  hoverTimer = setTimeout(() => { hoverTimer = null; send('hover', true); }, 140);
}
function cancelExpand() { clearTimeout(hoverTimer); hoverTimer = null; }
$('#sidebar').addEventListener('mouseenter', wantExpand);
document.addEventListener('mousemove', (e) => {
  // "Nothing" collapsed style: the card is off-screen, so watch the window edge instead.
  if (!S || S.sidebar || S.overlay || S.collapsedStyle !== 'hidden') return;
  const x = S.sidebarRight ? window.innerWidth - e.clientX : e.clientX;
  if (x <= 12) wantExpand(); else cancelExpand();
});
const busy = () => {
  const a = document.activeElement;
  return a && a !== document.body && (a.tagName === 'INPUT' || a.tagName === 'SELECT' || a.isContentEditable);
};
function collapseIfAway() {
  if (!S?.overlay || $('#sidebar').matches(':hover')) return;
  if (busy()) { document.activeElement.addEventListener('blur', () => setTimeout(collapseIfAway, 80), { once: true }); return; }
  send('hover', false);
}
$('#sidebar').addEventListener('mouseleave', () => {
  cancelExpand();
  if (S?.overlay) setTimeout(collapseIfAway, 350);
});
document.documentElement.addEventListener('mouseleave', () => { cancelExpand(); if (S?.overlay) setTimeout(collapseIfAway, 350); });
window.drift.on('menu-closed', () => setTimeout(collapseIfAway, 120));

// ------------------------------------------------------------------ messages from main
window.drift.on('state', (s) => { S = s; render(); syncWinctl(); });

// macOS: the window's real buttons (close, minimize, full screen / Split View) sit where the
// sidebar's dots are, and hide with them. Main is told where the dots are whenever that changes.
const MAC = /Macintosh/.test(navigator.userAgent);
let winctlKey = '';
function syncWinctl() {
  if (!MAC) return;
  const w = $('.winctl');
  let r = null;
  if (w && w.offsetParent !== null && getComputedStyle(w).display !== 'none') {
    const b = w.getBoundingClientRect();
    if (b.width > 0 && b.left >= 0 && b.right <= innerWidth && b.top >= 0) r = { x: Math.round(b.left), y: Math.round(b.top + b.height / 2) };
  }
  const k = JSON.stringify(r);
  if (k !== winctlKey) { winctlKey = k; send('winctl', r); }
}
if (MAC) {
  document.body.classList.add('mac-native');
  new ResizeObserver(syncWinctl).observe($('#sidebar'));
  new MutationObserver(syncWinctl).observe(document.body, { attributes: true, attributeFilter: ['class'] });
  document.addEventListener('transitionend', syncWinctl);
  addEventListener('resize', syncWinctl);
}
window.drift.on('focus-url', () => { url.focus(); url.select(); });
window.drift.on('find-open', openFind);
window.drift.on('found', (r) => { $('#findCount').textContent = r.total ? `${r.active}/${r.total}` : '0/0'; });
window.drift.on('ws-rename', () => setTimeout(startRename, 50));
window.drift.on('go', go);
send('ready');

