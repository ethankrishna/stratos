'use strict';
// Bridge for the Claude side panel (src/renderer/claude.html), a trusted local page.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('claude', {
  ask: (a) => ipcRenderer.send('claude:ask', a),
  stop: () => ipcRenderer.send('claude:stop'),
  reset: () => ipcRenderer.send('claude:reset'),
  confirm: (id, allow) => ipcRenderer.send('claude:confirm', id, allow),
  set: (k, v) => ipcRenderer.send('claude:set', k, v),
  open: (url) => ipcRenderer.send('claude:open', url),
  focusPage: () => ipcRenderer.send('claude:focusPage'),
  on: (channel, fn) => {
    if (!['event', 'init', 'theme', 'quick'].includes(channel)) return;
    ipcRenderer.on(`claude:${channel}`, (_e, d) => fn(d));
  },
  ready: () => ipcRenderer.send('claude:ready'),
});
