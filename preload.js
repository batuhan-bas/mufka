// The only bridge between the sandboxed renderer and the main process.
// Exposes a tiny, explicit API; no Node globals leak into the page.
// Bundled by electron-vite into out/preload/index.js (CommonJS, as sandboxed
// preloads require).

import { contextBridge, ipcRenderer, webUtils } from 'electron';

contextBridge.exposeInMainWorld('planner', {
  load: () => ipcRenderer.invoke('planner:load'),
  save: (data) => ipcRenderer.invoke('planner:save', data),
  notify: (payload) => ipcRenderer.invoke('planner:notify', payload),
  onNotifyFailed: (cb) => ipcRenderer.on('planner:notifyFailed', (_e, reminder) => cb(reminder)),
  export: (data) => ipcRenderer.invoke('planner:export', data),
  importPlans: () => ipcRenderer.invoke('planner:import'),
  // True in a packaged build; used to suppress dev-only test hooks.
  isPackaged: ipcRenderer.sendSync('mufka:isPackaged'),
  // Menu bar actions (Dosya, Görünüm tabs, new note).
  onMenu: (cb) => ipcRenderer.on('menu:action', (_e, action, arg) => cb(action, arg)),
  // macOS, and whether the window is full screen (the title bar's room for the traffic lights).
  isMac: process.platform === 'darwin',
  onFullScreen: (cb) => ipcRenderer.on('window:fullscreen', (_e, on) => cb(on)),
});

contextBridge.exposeInMainWorld('notes', {
  // The Mac App Store build: no updater, no AI clients (MCP), no Handy.
  isStore: ipcRenderer.sendSync('mufka:isStore'),
  tree: () => ipcRenderer.invoke('notes:tree'),
  all: () => ipcRenderer.invoke('notes:all'),
  // What changed in the vault since `version` (-1: everything): { version, full, changed, removed }.
  sync: (version) => ipcRenderer.invoke('notes:sync', version),
  read: (rel) => ipcRenderer.invoke('notes:read', rel),
  // base: the text the editor started from (keeps what another app added meanwhile).
  write: (rel, content, base) => ipcRenderer.invoke('notes:write', rel, content, base),
  create: (parentRel, name) => ipcRenderer.invoke('notes:create', parentRel, name),
  createFolder: (parentRel, name) => ipcRenderer.invoke('notes:createFolder', parentRel, name),
  rename: (rel, newName) => ipcRenderer.invoke('notes:rename', rel, newName),
  renameFolder: (rel, newName) => ipcRenderer.invoke('notes:renameFolder', rel, newName),
  move: (srcRel, destFolderRel) => ipcRenderer.invoke('notes:move', srcRel, destFolderRel),
  remove: (rel) => ipcRenderer.invoke('notes:delete', rel),
  removeFolder: (rel) => ipcRenderer.invoke('notes:deleteFolder', rel),
  dailyDates: () => ipcRenderer.invoke('notes:dailyDates'),
  readDaily: (dateKey) => ipcRenderer.invoke('notes:readDaily', dateKey),
  writeDaily: (dateKey, content, base) => ipcRenderer.invoke('notes:writeDaily', dateKey, content, base),
  deleteDaily: (dateKey) => ipcRenderer.invoke('notes:deleteDaily', dateKey),
  // File recovery: past versions of notes, and deleted notes (lib/history.mjs).
  historyList: (rel) => ipcRenderer.invoke('history:list', rel),
  historyGet: (rel, t) => ipcRenderer.invoke('history:get', rel, t),
  historyRestore: (rel, t) => ipcRenderer.invoke('history:restore', rel, t),
  historyDeleted: () => ipcRenderer.invoke('history:deleted'),
  historyRestoreDeleted: (rel, t) => ipcRenderer.invoke('history:restoreDeleted', rel, t),
  reveal: () => ipcRenderer.invoke('notes:reveal'),
  revealItem: (rel) => ipcRenderer.invoke('notes:revealItem', rel),
  vaultInfo: () => ipcRenderer.invoke('vault:info'),
  chooseVault: () => ipcRenderer.invoke('vault:choose'),
  useDefaultVault: () => ipcRenderer.invoke('vault:useDefault'),
  openExternal: (url) => ipcRenderer.invoke('notes:openExternal', url),
  clipFetch: (url) => ipcRenderer.invoke('clip:fetch', url),
  copy: (text) => ipcRenderer.invoke('app:copy', text),
  clipboardText: () => ipcRenderer.invoke('app:clipboardText'),
  exportMarkdown: (title, content) => ipcRenderer.invoke('notes:exportMarkdown', title, content),
  exportPDF: (title, src, noteDir, html) => ipcRenderer.invoke('notes:exportPDF', title, src, noteDir, html),
  // Attachments (<vault>/Ekler).
  attachList: () => ipcRenderer.invoke('attach:list'),
  // noteDir: the folder of the note the files are added to (attachments may
  // live next to notes, lib/layout.mjs)
  attachPaste: (noteDir) => ipcRenderer.invoke('attach:paste', noteDir),
  attachPick: (noteDir) => ipcRenderer.invoke('attach:pick', noteDir),
  attachAddFiles: (paths, noteDir) => ipcRenderer.invoke('attach:addFiles', paths, noteDir),
  // A drawing's images (lib/drawing.mjs "Embedded Files").
  attachReadImage: (rel) => ipcRenderer.invoke('attach:readImage', rel),
  attachWriteImage: (noteDir, name, dataURL) => ipcRenderer.invoke('attach:writeImage', noteDir, name, dataURL),
  // File.path was removed in Electron 32; this is its replacement for files
  // dropped from Finder.
  pathForFile: (file) => webUtils.getPathForFile(file),
  layout: () => ipcRenderer.invoke('notes:layout'),
  // Run a ```dataviewjs script in the sandbox window (main.js).
  runDataviewJs: (payload) => ipcRenderer.invoke('dataview:runJs', payload),
  // Draw a ```mermaid diagram (SVG text) in the sandbox window.
  renderMermaid: (code) => ipcRenderer.invoke('mermaid:render', code),
  // Appearance: 'system' | 'light' | 'dark'.
  theme: () => ipcRenderer.invoke('theme:get'),
  setTheme: (choice) => ipcRenderer.invoke('theme:set', choice),
  // Today's plan in the macOS menu bar / Windows tray: on or off.
  // Voice: Handy (dictation) installed?, and start/stop its recording.
  voice: () => ipcRenderer.invoke('voice:status'),
  handyToggle: () => ipcRenderer.invoke('voice:handyToggle'),
  // A 16 kHz mono WAV (bytes) → { text } from Handy; cancel stops it.
  transcribe: (wav) => ipcRenderer.invoke('voice:transcribe', wav),
  // The audio as it is (bytes, file name) → { text } from VoiceStudio's local server.
  studioTranscribe: (data, name) => ipcRenderer.invoke('voice:studioTranscribe', data, name),
  openStudio: () => ipcRenderer.invoke('voice:openStudio'),
  cancelTranscribe: () => ipcRenderer.invoke('voice:cancel'),
  saveAudio: (noteDir, name, data) => ipcRenderer.invoke('voice:saveAudio', noteDir, name, data),
  micAccess: () => ipcRenderer.invoke('voice:micAccess'),
  // Quick note (⌃⌥N): where a line would go ({ to: note title | null for the
  // daily note}), add it, close the box.
  quickTarget: (text) => ipcRenderer.invoke('quick:target', text),
  quickAdd: (text) => ipcRenderer.invoke('quick:add', text),
  quickClose: () => ipcRenderer.invoke('quick:close'),
  menubar: () => ipcRenderer.invoke('menubar:get'),
  setMenubar: (on) => ipcRenderer.invoke('menubar:set', on),
  // AI clients (MCP): { enabled, allowWrite, allowTicks, json, command }; set takes any of the three switches.
  mcp: () => ipcRenderer.invoke('mcp:get'),
  setMcp: (patch) => ipcRenderer.invoke('mcp:set', patch),
  // Updates: { state, version?, percent?, error?, auto, current, packaged } (lib/updates.mjs).
  updates: () => ipcRenderer.invoke('update:get'),
  setUpdates: (patch) => ipcRenderer.invoke('update:set', patch),
  checkUpdates: () => ipcRenderer.invoke('update:check'),
  installUpdate: () => ipcRenderer.invoke('update:install'),
  onUpdateState: (cb) => ipcRenderer.on('update:state', (_e, s) => cb(s)),
  bookmarks: () => ipcRenderer.invoke('bookmarks:list'),
  treeStyles: () => ipcRenderer.invoke('treestyle:read'),
  saveTreeStyles: (data) => ipcRenderer.invoke('treestyle:write', data),
  toggleBookmark: (rel) => ipcRenderer.invoke('bookmarks:toggle', rel),
  attachOpen: (rel) => ipcRenderer.invoke('attach:open', rel),
  attachUnused: () => ipcRenderer.invoke('attach:unused'),
  attachTrash: (names) => ipcRenderer.invoke('attach:trash', names),
  // Fired when the window regains focus so the renderer can re-read the folder.
  onChanged: (cb) => ipcRenderer.on('notes:changed', () => cb()),
});

// Wispr Flow connection (sign-in happens in the browser; tokens stay in main).
contextBridge.exposeInMainWorld('wispr', {
  status: () => ipcRenderer.invoke('wispr:status'),
  connect: () => ipcRenderer.invoke('wispr:connect'),
  cancel: () => ipcRenderer.invoke('wispr:cancel'),
  disconnect: () => ipcRenderer.invoke('wispr:disconnect'),
  refresh: () => ipcRenderer.invoke('wispr:refresh'),
  // Bring Wispr Flow meetings into the vault now (it also runs every 15 min).
  sync: () => ipcRenderer.invoke('wispr:sync'),
  onSynced: (cb) => ipcRenderer.on('wispr:synced', (_e, r) => cb(r)),
});

// Calendars shown in the Planner (read-only; sign-in and requests stay in main).
contextBridge.exposeInMainWorld('calendars', {
  status: () => ipcRenderer.invoke('calendar:status'),
  // provider: 'microsoft' | 'google'
  connect: (provider) => ipcRenderer.invoke('calendar:connect', provider),
  cancel: (provider) => ipcRenderer.invoke('calendar:cancel', provider),
  disconnect: (provider) => ipcRenderer.invoke('calendar:disconnect', provider),
  refresh: () => ipcRenderer.invoke('calendar:refresh'),
  setShown: (provider, calendarId, shown) => ipcRenderer.invoke('calendar:setShown', provider, calendarId, shown),
  events: (from, to) => ipcRenderer.invoke('calendar:events', from, to),
  // Main says the calendars changed (connected, hidden, refreshed…).
  onChanged: (cb) => ipcRenderer.on('calendar:changed', () => cb()),
});
