// Electron main process. Owns the window and all disk access. The renderer
// never touches the filesystem directly; it talks through the preload bridge.
// Bundled by electron-vite into out/main/index.js.

import { app, BrowserWindow, ipcMain, Notification, dialog, Menu, Tray, shell, nativeTheme, clipboard, nativeImage, protocol, safeStorage, net, session, systemPreferences, globalShortcut, screen } from 'electron';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { auth } from '@modelcontextprotocol/sdk/client/auth.js';
import electronUpdater from 'electron-updater';
import * as np from './lib/notespath.mjs';
import * as lk from './lib/links.mjs';
import * as at from './lib/attach.mjs';
import * as bm from './lib/bookmarks.mjs';
import * as ts from './lib/treestyle.mjs';
import { resolveVaultRoot, vaultChoiceError, defaultNotesPlace, moveNotesFolder } from './lib/vault.mjs';
import { isExternalChange } from './lib/watch.mjs';
import { createVaultIO, fontResponse, ATTACH_MIME } from './lib/vault-io.mjs';
import { createSenderCheck } from './lib/ipc-guard.mjs';
import { createHistory } from './lib/history.mjs';
import { createVaultCache } from './lib/vault-cache.mjs';
import { autoUpdatesOn } from './lib/updates.mjs';
import { migrate } from './lib/migrate.mjs';
import { todayPlans, todayEvents, mergeDay, menubarTitle, menubarRows, menubarTasks } from './lib/menubar.mjs';
import { isBoard, parseBoard, dayTasks } from './lib/kanban.mjs';
import { attachmentsDirFor, hiddenAttachmentsFolder } from './lib/layout.mjs';
import * as wp from './lib/wispr.mjs';
import * as cal from './lib/calendar.mjs';
import { quickTarget, appendLine, dailyLine } from './lib/quicknote.mjs';
import { dayKey } from './lib/dates.mjs';

// Where the renderer pages come from: the Vite dev server while developing
// (`electron-vite dev` sets ELECTRON_RENDERER_URL), the built files otherwise.
// __dirname is out/main in both cases.
function loadPage(win, page) {
  const devUrl = process.env.ELECTRON_RENDERER_URL;
  if (!app.isPackaged && devUrl) return win.loadURL(`${devUrl}/${page}`);
  return win.loadFile(path.join(__dirname, '../renderer', page));
}

// The store builds: the Mac App Store one (electron-builder.mas.cjs) runs in
// the App Sandbox, the Microsoft Store one (electron-builder.msstore.cjs) is an
// MSIX package. The store updates them, and the AI clients (MCP) and Handy,
// which need other programs to reach Mufka or the other way round, are left out.
// MUFKA_STORE=1 shows the store version's screens in a normal build.
const STORE = Boolean(process.mas || process.windowsStore) || process.env.MUFKA_STORE === '1';
// The user's real home: in the sandbox app.getPath('home') is the app's container.
const realHome = () => os.userInfo().homedir;

// The custom scheme that serves vault attachments must be registered as a
// privileged (standard, secure) scheme before the app is ready, so the renderer
// CSP can allow it for img-src.
const ATTACH_SCHEME = 'mufka-att';
// The fonts Draw's editor needs (out/renderer/excalidraw/fonts): fonts loaded
// from file:// fail CORS, so they come from this scheme, read-only and only
// from that folder.
const FONT_SCHEME = 'mufka-font';
protocol.registerSchemesAsPrivileged([
  { scheme: ATTACH_SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } },
  { scheme: FONT_SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } },
]);

// Ensure the app name (and thus the userData folder and the first menu title)
// is "Mufka" even when run unpackaged in development. Packaged builds already
// get this from the bundle; this keeps dev consistent with production.
app.setName('Mufka');

const DATA_FILE = 'planlar.json';
const appRenderers = new Set();

// Reading and writing the vault, with its path checks (lib/vault-io.mjs).
const {
  writeFileAtomic, readJson, obsidianSettings, bookmarksRead, bookmarksWrite, layout, dailyRoot, ensureNotesDirs,
  safeAbs, checkedVaultPath, mutationAbs, attachAbs, attachTrash, attachOpen, isGunlukRoot, readIfFile,
  saveFromEditor, trashNote, trashFolder, readDaily, writeDaily, deleteDaily, attachResponse,
} = createVaultIO({
  notesRoot, isDir, readSettings, writeSettings, noteOwnWrite, keepBefore, keepDeleted, shell, attachUnused, cleanableAttachDir,
});

function dataPath() {
  return path.join(app.getPath('userData'), DATA_FILE);
}

// Read the store as a parsed object, or null if there is no file yet.
// Migration lives in the renderer (shared lib); main stays format-agnostic.
function readStore() {
  const file = dataPath();
  try {
    const text = fs.readFileSync(file, 'utf8');
    return JSON.parse(text);
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    // A corrupt file must not wipe the user's data. Keep a dated copy and
    // report the failure so the renderer can start from empty without saving
    // over the original until the user acts.
    if (err instanceof SyntaxError) {
      try {
        fs.copyFileSync(file, `${file}.corrupt-${Date.now()}`);
      } catch (_) { /* best effort */ }
      return null;
    }
    throw err;
  }
}

// Write atomically: serialize to a temp file in the same directory, then rename
// over the real file. A crash mid-write leaves the original intact.
function writeStore(data) {
  writeFileAtomic(dataPath(), JSON.stringify(data, null, 2));
  if (tray) updateTray();
}

// --- Handy: dictation (https://handy.computer) --------------------------------
// Handy turns speech into text and types it where the caret is; Mufka only
// starts and stops it, with Handy's own command-line flag, sent to the running
// Handy (started hidden first when it is not running).
// MUFKA_HANDY_PATH points at another program (the e2e test's stand-in).
function handyPath() {
  if (STORE) return null;
  const home = app.getPath('home');
  const places = process.env.MUFKA_HANDY_PATH ? [process.env.MUFKA_HANDY_PATH]
    : process.platform === 'darwin' ? ['/Applications/Handy.app/Contents/MacOS/handy', path.join(home, 'Applications/Handy.app/Contents/MacOS/handy')]
      : process.platform === 'win32' ? [path.join(process.env.LOCALAPPDATA || '', 'Handy', 'handy.exe'), path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Handy', 'handy.exe'), path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Handy', 'handy.exe')]
        : ['/usr/bin/handy', '/usr/local/bin/handy'];
  return places.find((p) => { try { return fs.statSync(p).isFile(); } catch { return false; } }) || null;
}
function handyRunning(bin) {
  try {
    if (process.platform === 'win32') return /handy\.exe/i.test(spawnSync('tasklist', ['/FI', `IMAGENAME eq ${path.basename(bin)}`, '/NH'], { encoding: 'utf8', timeout: 3000 }).stdout || '');
    return spawnSync('pgrep', ['-if', bin], { timeout: 3000 }).status === 0;
  } catch { return false; }
}
// A Handy that cannot be started reports it as an 'error' event; left
// unhandled, that would take down the main process.
const runDetached = (bin, args) => { const c = spawn(bin, args, { detached: true, stdio: 'ignore' }); c.on('error', () => {}); c.unref(); };
async function handyToggle() {
  const bin = handyPath();
  if (!bin) throw new Error('Handy is not installed');
  if (!handyRunning(bin)) {
    runDetached(bin, ['--start-hidden']);
    await new Promise((r) => setTimeout(r, 2500));
  }
  runDetached(bin, ['--toggle-transcription']);
  return { ok: true };
}

// A recording or an audio file turned into text by Handy, headless: the
// renderer sends a 16 kHz mono WAV (lib/audio.mjs); it goes to a temporary
// file, `handy --transcribe-file <wav> --json` reads it with the model chosen
// in Handy, and the text comes back. One at a time; cancel stops it.
let handyJob = null;
function handyTranscribe(wav) {
  const bin = handyPath();
  if (!bin) throw new Error('Handy is not installed');
  const bytes = Buffer.from(wav instanceof Uint8Array ? wav : new Uint8Array(wav || []));
  if (bytes.length < 44 || bytes.toString('latin1', 0, 4) !== 'RIFF') throw new Error('Not a WAV recording');
  if (bytes.length > 2 * 60 * 60 * 32000) throw new Error('Recordings up to two hours');
  if (handyJob) throw new Error('Handy is already writing one down');
  const file = path.join(app.getPath('temp'), `mufka-voice-${crypto.randomUUID()}.wav`);
  fs.writeFileSync(file, bytes);
  return new Promise((resolve, reject) => {
    const child = spawn(bin, ['--transcribe-file', file, '--json'], { stdio: ['ignore', 'pipe', 'pipe'] });
    handyJob = child;
    let out = ''; let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    const timer = setTimeout(() => child.kill(), 30 * 60 * 1000);
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      handyJob = null;
      fs.rmSync(file, { force: true });
      if (signal) { reject(new Error('Stopped')); return; }
      try {
        const res = JSON.parse(out.trim().split('\n').pop());
        resolve({ text: String(res.text || '').trim(), seconds: res.audio_secs || 0 });
      } catch {
        const why = (err.match(/\]\[(?:ERROR|WARN)\][^\n]*/g) || []).pop() || `Handy stopped (${code})`;
        reject(new Error(/model/i.test(why) ? 'Handy has no model yet: open Handy and download one' : why.replace(/^.*\]\s*/, '')));
      }
    });
    child.on('error', (e) => { clearTimeout(timer); handyJob = null; fs.rmSync(file, { force: true }); reject(e); });
  });
}
// VoiceStudio (https://voicestudio.sh): a local speech app with a server on
// this computer (127.0.0.1:3900, no key on loopback). A recording or an audio
// file goes to its /transcribe as it is; the text comes back. Mufka finds it
// while it runs; nothing to set up.
// MUFKA_STUDIO_URL: a stand-in server for the tests.
const studioUrl = () => process.env.MUFKA_STUDIO_URL || 'http://127.0.0.1:3900';
const STUDIO_APP = process.platform === 'darwin'
  ? ['/Applications/VoiceStudio.app', path.join(app.getPath('home'), 'Applications/VoiceStudio.app')]
  : [path.join(process.env.LOCALAPPDATA || '', 'Programs', 'VoiceStudio', 'VoiceStudio.exe')];
const studioApp = () => STUDIO_APP.find((p) => p && fs.existsSync(p)) || null;
async function studioRunning() {
  try {
    const r = await fetch(`${studioUrl()}/health`, { signal: AbortSignal.timeout(1500) });
    return r.ok && (await r.json()).status === 'ok';
  } catch { return false; }
}
let studioJob = null;
async function studioTranscribe(data, name) {
  const bytes = Buffer.from(data instanceof Uint8Array ? data : new Uint8Array(data || []));
  if (!bytes.length) throw new Error('No recording');
  if (bytes.length > 500 * 1024 * 1024) throw new Error('Recordings up to 500 MB');
  if (studioJob) throw new Error('VoiceStudio is already writing one down');
  const ext = path.extname(String(name || '')).toLowerCase();
  const file = AUDIO_EXT.has(ext) ? path.basename(String(name)) : 'recording.webm';
  const form = new FormData();
  form.append('audio', new Blob([bytes]), file);
  // 'accurate' uses the speech-to-text model chosen in VoiceStudio; the
  // default ('fast') always uses its small dictation model.
  form.append('mode', 'accurate');
  studioJob = new AbortController();
  const timer = setTimeout(() => studioJob && studioJob.abort(), 60 * 60 * 1000);
  try {
    const r = await fetch(`${studioUrl()}/transcribe`, { method: 'POST', body: form, signal: studioJob.signal });
    const res = await r.json().catch(() => ({}));
    if (!r.ok) {
      const d = res.detail || {};
      if (d.error === 'asr_model_missing') throw new Error('VoiceStudio has no speech-to-text model yet: download one in its Model Catalogue');
      throw new Error(`VoiceStudio: ${d.message || (typeof d === 'string' ? d : '') || `error ${r.status}`}`);
    }
    return { text: String(res.text || '').trim(), seconds: res.duration_s || 0 };
  } catch (e) {
    if (e.name === 'AbortError') throw new Error('Stopped');
    if (e.cause && e.cause.code === 'ECONNREFUSED') throw new Error('VoiceStudio is not running: open it and try again');
    throw e;
  } finally { clearTimeout(timer); studioJob = null; }
}
// The recording itself kept with its note, in the attachments of `noteDir`.
const AUDIO_EXT = new Set(['.m4a', '.mp3', '.wav', '.webm', '.ogg', '.oga', '.flac', '.aac']);
function saveAudio(noteDir, name, data) {
  const ext = path.extname(String(name || '')).toLowerCase();
  if (!AUDIO_EXT.has(ext)) throw new Error('Not an audio file');
  const bytes = Buffer.from(data instanceof Uint8Array ? data : new Uint8Array(data || []));
  if (bytes.length > at.MAX_ATTACH_BYTES) throw new Error('File too large (50 MB max)');
  const dirRel = attachDirRel(noteDir);
  const dirAbs = attachDirAbs(noteDir);
  const file = uniqueAttachName(path.basename(String(name)), dirAbs);
  writeFileAtomic(checkedVaultPath(path.join(dirAbs, file)), bytes);
  return { rel: dirRel ? `${dirRel}/${file}` : file, name: file };
}

// --- menu bar (macOS) / system tray (Windows): today's plans ----------------
// Next to the icon the plan going on now or the next one ("Tennis · in 25m",
// macOS only); the menu lists today's plans (lib/menubar.mjs). On unless
// settings.json has menubar: false (Settings → Appearance).
let tray = null;
const menubarOn = () => readSettings().menubar !== false;
// The plans as saved, read without readStore's corrupt-file copy (this runs
// every minute).
function savedPlans() {
  try { return migrate(JSON.parse(fs.readFileSync(dataPath(), 'utf8'))).items || []; } catch { return []; }
}
function trayIcon() {
  if (process.platform === 'darwin') {
    // Black on transparent; macOS tints it for light and dark menu bars (and @2x).
    const img = nativeImage.createFromPath(path.join(__dirname, '../../build/trayTemplate.png'));
    img.setTemplateImage(true);
    return img;
  }
  return nativeImage.createFromPath(path.join(__dirname, '../../build/icon.png')).resize({ width: 32, height: 32, quality: 'best' });
}
// Bring Mufka forward (a window again if it was closed) and do a menu action
// there: this week's planner, or a task on its board.
function openFromTray(action = 'planner', arg) {
  const win = mainWindow() || createWindow();
  if (win.isMinimized()) win.restore();
  win.show(); win.focus();
  const go = () => win.webContents.send('menu:action', action, arg);
  if (win.webContents.isLoading()) win.webContents.once('did-finish-load', go); else go();
}
const openPlannerFromTray = () => openFromTray('planner');
// Today's calendar events for the menu (asked at most every 10 minutes, and
// again when the calendars change) and board tasks due today or late (read at
// most every 5 minutes).
let trayEvents = { day: '', at: 0, events: [], asking: false };
let trayTasks = { day: '', at: 0, tasks: [] };
const localDay = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
function trayCalendar(now) {
  const day = localDay(now);
  if (trayEvents.asking || (trayEvents.day === day && Date.now() - trayEvents.at < 10 * 60 * 1000)) return trayEvents.day === day ? trayEvents.events : [];
  if (!Object.keys(PROVIDERS).some((id) => calState(id).tokens)) { trayEvents = { day, at: Date.now(), events: [], asking: false }; return []; }
  trayEvents.asking = true;
  const from = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const to = new Date(from.getFullYear(), from.getMonth(), from.getDate() + 1);
  calendarEvents(from.toISOString(), to.toISOString())
    .then((res) => { trayEvents = { day, at: Date.now(), events: res.events || [], asking: false }; })
    .catch(() => { trayEvents = { ...trayEvents, day, at: Date.now(), asking: false }; })
    .finally(() => { if (tray) updateTray(); });
  return trayEvents.day === day ? trayEvents.events : [];
}
function trayBoardTasks(now) {
  const day = localDay(now);
  if (trayTasks.day === day && Date.now() - trayTasks.at < 5 * 60 * 1000) return trayTasks.tasks;
  const tasks = [];
  try {
    const templates = layout().templates ? `${layout().templates}/` : null;
    for (const n of collectNotes()) {
      if ((templates && n.rel.startsWith(templates)) || !isBoard(n.content)) continue;
      const board = n.rel.replace(/^.*\//, '').replace(/\.md$/i, '');
      for (const t of dayTasks(parseBoard(n.content), day, true)) tasks.push({ ...t, rel: n.rel, board });
    }
  } catch { /* the vault cannot be read now: no tasks this time */ }
  trayTasks = { day, at: Date.now(), tasks };
  return tasks;
}
function updateTray() {
  if (!menubarOn()) { if (tray) { tray.destroy(); tray = null; } return; }
  if (!tray) {
    tray = new Tray(trayIcon());
    // Windows opens a tray icon's menu on the right button only.
    if (process.platform === 'win32') tray.on('click', () => tray.popUpContextMenu());
  }
  const now = new Date();
  const plans = mergeDay(todayPlans(savedPlans(), now), todayEvents(trayCalendar(now), now));
  const title = menubarTitle(plans, now);
  if (process.platform === 'darwin') tray.setTitle(title ? ` ${title}` : '', { fontType: 'monospacedDigit' });
  tray.setToolTip(title ? `Mufka · ${title}` : 'Mufka');
  const rows = menubarRows(plans, now);
  const tasks = menubarTasks(trayBoardTasks(now));
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Today', enabled: false },
    ...(rows.length ? rows.map((r) => ({ label: r.label, enabled: !r.past, click: openPlannerFromTray })) : [{ label: 'Nothing planned', enabled: false }]),
    ...(tasks.length ? [{ type: 'separator' }, { label: 'Tasks', enabled: false },
      ...tasks.map((t) => ({ label: t.label, click: () => openFromTray('open-task', { rel: t.task.rel, ci: t.task.ci, ki: t.task.ki }) }))] : []),
    { type: 'separator' },
    { label: 'Quick note…', accelerator: QUICK_KEY, registerAccelerator: false, click: () => openQuick() },
    { label: 'Open the planner', click: openPlannerFromTray },
    { label: process.platform === 'darwin' ? 'Hide from the menu bar' : 'Hide from the tray', click: () => { writeSettings({ menubar: false }); updateTray(); } },
  ]));
}
// On every minute, so the countdown and the day stay right.
function startTray() {
  updateTray();
  setTimeout(() => { updateTray(); setInterval(updateTray, 60000).unref(); }, 60000 - (Date.now() % 60000) + 50).unref();
}


// --- settings -------------------------------------------------------------
// <userData>/settings.json: { vaultPath?, vaultBookmark? (store build), theme?, vaultRoot?, mcp? }. Unknown
// keys are kept. vaultRoot and mcp are read by the MCP server (mcp/).

function settingsPath() { return path.join(app.getPath('userData'), 'settings.json'); }
function readSettings() {
  try { return JSON.parse(fs.readFileSync(settingsPath(), 'utf8')) || {}; } catch { return {}; }
}
// --- appearance: 'system' (default) follows macOS / Windows, or 'light' / 'dark'.
// nativeTheme drives the page's prefers-color-scheme, so the CSS switches its
// colour tokens by itself; the window background and the Windows title bar
// buttons follow here.
const THEMES = ['system', 'light', 'dark'];
const themeChoice = () => (THEMES.includes(readSettings().theme) ? readSettings().theme : 'system');
const CHROME = { dark: { bg: '#1e2025', fg: '#e4e6ea' }, light: { bg: '#ffffff', fg: '#1f2329' } };
const chrome = () => CHROME[nativeTheme.shouldUseDarkColors ? 'dark' : 'light'];
function applyChrome() {
  const c = chrome();
  for (const w of BrowserWindow.getAllWindows()) {
    if (!appRenderers.has(w.webContents.id)) continue;
    w.setBackgroundColor(c.bg);
    if (w === quickWin) continue;
    if (process.platform !== 'darwin' && w.setTitleBarOverlay) w.setTitleBarOverlay({ color: c.bg, symbolColor: c.fg, height: 44 });
  }
}

function writeSettings(patch) {
  const next = { ...readSettings(), ...patch };
  for (const k of Object.keys(next)) if (next[k] === undefined) delete next[k];
  fs.mkdirSync(path.dirname(settingsPath()), { recursive: true });
  writeFileAtomic(settingsPath(), JSON.stringify(next, null, 2));
}

// --- AI clients (MCP) ----------------------------------------------------
// out/main/mcp-server.js (mcp/server.mjs) is started by the AI client, with
// this app's own binary as Node (ELECTRON_RUN_AS_NODE), so nothing else needs
// installing. It reads settings.mcp on every call: off by default, and
// read-only unless writing (or ticking tasks from its views) is allowed.
function mcpSettings() {
  const m = readSettings().mcp || {};
  return { enabled: m.enabled === true, allowWrite: m.allowWrite === true, allowTicks: m.allowTicks === true };
}
// What Settings shows and copies: the Claude Desktop / Cursor JSON and the
// Claude Code command, with this install's real paths.
function mcpInfo() {
  const args = [path.join(app.getAppPath(), 'out', 'main', 'mcp-server.js'), '--user-data', app.getPath('userData')];
  const json = JSON.stringify({ mcpServers: { mufka: { command: process.execPath, args, env: { ELECTRON_RUN_AS_NODE: '1' } } } }, null, 2);
  // Quoted for the shell the command is pasted into (macOS/Linux: sh; Windows paths keep their backslashes).
  const q = (s) => (process.platform === 'win32' ? `"${s}"` : `"${s.replace(/(["\\$`])/g, '\\$1')}"`);
  const command = `claude mcp add --transport stdio --scope user --env ELECTRON_RUN_AS_NODE=1 mufka -- ${[process.execPath, ...args].map(q).join(' ')}`;
  return { ...mcpSettings(), json, command };
}

// --- updates ------------------------------------------------------------
// The installed app looks for a newer Mufka on GitHub Releases at start and
// every 6 hours (unless Settings → Updates says not to), downloads it in the
// background, and installs it when Mufka quits or the user clicks Restart.
// Never in development or tests (not packaged). MUFKA_UPDATE_FEED points at
// another feed (a local test server).
const UPDATE_EVERY = 6 * 60 * 60 * 1000;
let updateState = { state: 'idle' };
let updater = null;
function setUpdateState(next) {
  updateState = next;
  for (const w of BrowserWindow.getAllWindows()) w.webContents.send('update:state', updateInfo());
}
function updateInfo() {
  return { ...updateState, auto: autoUpdatesOn(readSettings()), current: app.getVersion(), packaged: app.isPackaged };
}
function checkForUpdates() {
  if (!updater || updateState.state === 'checking' || updateState.state === 'downloading' || updateState.state === 'ready') return;
  updater.checkForUpdates().catch((err) => setUpdateState({ state: 'error', error: err.message.split('\n')[0] }));
}
function initUpdates() {
  if (!app.isPackaged || STORE) return;
  updater = electronUpdater.autoUpdater;
  updater.logger = console;
  updater.autoDownload = true;
  updater.autoInstallOnAppQuit = true;
  // The feed is GitHub Releases, from app-update.yml in the app's resources
  // (written by electron-builder from package.json build.publish).
  if (process.env.MUFKA_UPDATE_FEED) updater.setFeedURL({ provider: 'generic', url: process.env.MUFKA_UPDATE_FEED });
  updater.on('checking-for-update', () => setUpdateState({ state: 'checking' }));
  updater.on('update-not-available', () => setUpdateState({ state: 'none' }));
  updater.on('update-available', (info) => setUpdateState({ state: 'downloading', version: info.version }));
  updater.on('download-progress', (p) => setUpdateState({ state: 'downloading', version: updateState.version, percent: p.percent }));
  updater.on('update-downloaded', (info) => { console.log(`Mufka ${info.version} is ready to install`); setUpdateState({ state: 'ready', version: info.version }); });
  updater.on('error', (err) => setUpdateState({ state: 'error', error: String(err && err.message || err).split('\n')[0] }));
  setTimeout(() => { if (autoUpdatesOn(readSettings())) checkForUpdates(); }, 10000);
  setInterval(() => { if (autoUpdatesOn(readSettings())) checkForUpdates(); }, UPDATE_EVERY).unref();
}

// --- notes vault --------------------------------------------------------
// The vault root is <userData>/Notlar unless the user chose another folder
// (Dosya > Vault klasörünü değiştir…), e.g. an existing Obsidian vault. Folders are real directories; notes are
// .md files at any depth. The renderer sends vault-relative paths; main ALWAYS
// re-sanitises every segment and checks the result is inside the vault AND that
// no symlink escapes it (np.realInside). Dotfiles/dot-dirs and non-.md files are
// ignored. Daily notes live in Günlük/YYYY-MM-DD.md; the Günlük folder itself
// cannot be renamed/moved/trashed.

// Documents/Mufka, where people can see their notes in Finder and iCloud's
// Documents sync carries them. Older Mufkas kept them in userData (Notlar,
// then Notes); those are moved over once, on start (lib/vault.mjs).
function isDir(p) { try { return fs.statSync(p).isDirectory(); } catch { return false; } }
function hasFiles(p) { try { return fs.readdirSync(p).some((n) => !n.startsWith('.')); } catch { return false; } }
function notesPlace() {
  return defaultNotesPlace({
    userData: app.getPath('userData'), documents: app.getPath('documents'),
    settings: readSettings(), isDir, hasFiles,
  });
}
function defaultNotesRoot() { return notesPlace().root; }
// Once: notes still in the old app-data folder go to Documents/Mufka. Not when
// the user chose a folder of their own. If it fails (say macOS refuses access
// to Documents), the notes keep being read where they are and it is tried on
// the next start.
function moveNotesToDocuments() {
  if (typeof readSettings().vaultPath === 'string') return;
  const place = notesPlace();
  if (!place.move) return;
  try {
    const res = moveNotesFolder(place.legacy, place.docs, fs);
    writeSettings({ notesInDocuments: true });
    console.log(`Notes moved to ${place.docs}${res.copied ? ' (copied; the old folder was kept)' : ''}`);
  } catch (err) {
    console.error(`Could not move the notes to ${place.docs}: ${err.message}`);
  }
}
// Set at startup and when the user switches vaults.
let vault = { root: null, custom: false, missing: null };
// The store build reaches a folder outside its sandbox only through the
// bookmark macOS handed over when the user picked it, opened on every start.
let stopVaultAccess = null;
function openVaultAccess() {
  if (stopVaultAccess) { stopVaultAccess(); stopVaultAccess = null; }
  const mark = readSettings().vaultBookmark;
  if (!process.mas || typeof mark !== 'string' || !mark) return;
  try { stopVaultAccess = app.startAccessingSecurityScopedResource(mark); } catch (err) { console.error(`Notes folder bookmark: ${err.message}`); }
}
function loadVault() {
  openVaultAccess();
  vault = resolveVaultRoot(readSettings(), defaultNotesRoot(), isDir);
  // The MCP server runs without Electron and cannot ask for the Documents
  // folder (redirected on some Windows setups); it reads the root from here.
  if (readSettings().vaultRoot !== notesRoot()) writeSettings({ vaultRoot: notesRoot() });
}
function notesRoot() { return vault.root || defaultNotesRoot(); }
// --- tree colours and icons: .mufka/tree.json in the vault ---
// Like Obsidian's .obsidian folder, so they travel with the notes (iCloud,
// Git, another Mac). The folder is made only when someone first picks an
// icon or a colour. Read and written through the same vault checks as notes.
function treeStyleDir() { return path.join(notesRoot(), '.mufka'); }
function treeStyleRead() {
  const file = path.join(treeStyleDir(), 'tree.json');
  if (!fs.existsSync(file)) return { exists: false, items: {}, order: {} };
  const json = readJson(file) || {};
  return { exists: true, items: ts.sanitizeStyles(json), order: ts.sanitizeOrder(json.order) };
}
// { items, order } from the renderer (see lib/treestyle.mjs).
function treeStyleWrite(data) {
  const clean = ts.sanitizeStyles(data && data.items);
  const order = ts.sanitizeOrder(data && data.order);
  const dir = treeStyleDir();
  const file = path.join(dir, 'tree.json');
  if (!Object.keys(clean).length && !Object.keys(order).length && !fs.existsSync(file)) return { ok: true };
  if (!fs.existsSync(dir)) fs.mkdirSync(checkedVaultPath(dir));
  else if (!fs.lstatSync(dir).isDirectory()) throw new Error('invalid path');
  writeFileAtomic(checkedVaultPath(file), ts.stylesFile(clean, order));
  return { ok: true };
}

// --- bookmarks ---
function bookmarksToggle(rel) {
  const r = at.normalizeRel(String(rel || ''));
  if (!r) throw new Error('Not a note');
  safeAbs(r); // inside the vault
  const next = bm.toggleBookmark(bookmarksRead(), r);
  bookmarksWrite(next);
  return bm.bookmarkedPaths(next);
}
function bookmarksFollow(oldRel, newRel) {
  try {
    const cur = bookmarksRead();
    const next = bm.renameBookmark(cur, oldRel, newRel);
    if (JSON.stringify(next) !== JSON.stringify(cur)) bookmarksWrite(next);
  } catch { /* bookmarks are a convenience: never fail a rename for them */ }
}





// --- attachments (<vault>/Ekler) ----------------------------------------

// Vault-relative folder that new attachments of a note in `noteDir` go to.
function attachDirRel(noteDir) { return attachmentsDirFor(layout(), String(noteDir || '')); }
function attachDirAbs(noteDir) { return safeAbs(attachDirRel(noteDir)); }


// Vault-relative paths of every non-note file (images, PDFs…), for resolving
// links. Same walk rules as walkVault: no dot entries, no symlinks.
function vaultFiles() {
  const out = [];
  const walk = (absDir, rel) => {
    let entries;
    try { entries = fs.readdirSync(absDir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.name.startsWith('.') || e.isSymbolicLink()) continue;
      const childRel = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(path.join(absDir, e.name), childRel);
      else if (e.isFile() && !e.name.toLowerCase().endsWith('.md')) out.push(childRel);
    }
  };
  walk(notesRoot(), '');
  return out;
}

// Sanitise a file name, preserving its extension, and make it unique in the
// folder `dirAbs` (created if needed).
function uniqueAttachName(rawName, dirAbs) {
  fs.mkdirSync(dirAbs, { recursive: true });
  const dot = String(rawName || '').lastIndexOf('.');
  const ext = dot > 0 ? rawName.slice(dot).toLowerCase() : '';
  const base = np.sanitizeTitle(dot > 0 ? rawName.slice(0, dot) : rawName);
  const existing = new Set(fs.readdirSync(dirAbs).map((n) => n.toLowerCase()));
  let name = `${base}${ext}`;
  for (let n = 2; existing.has(name.toLowerCase()); n += 1) name = `${base} ${n}${ext}`;
  return name;
}

// Copy a source file into the attachment folder of a note in `noteDir` (size +
// type checked). Returns { rel, name, isImage } (rel = vault path) or { error }.
function copyIntoAttachments(srcAbs, suggestedName, noteDir) {
  let st;
  try { st = fs.statSync(srcAbs); } catch { return { error: 'Could not read the file' }; }
  if (!st.isFile()) return { error: 'Could not read the file' };
  if (st.size > at.MAX_ATTACH_BYTES) return { error: 'File too large (50 MB max)' };
  const dirRel = attachDirRel(noteDir);
  const dirAbs = attachDirAbs(noteDir);
  const name = uniqueAttachName(suggestedName || path.basename(srcAbs), dirAbs);
  fs.copyFileSync(srcAbs, path.join(dirAbs, name));
  return { rel: dirRel ? `${dirRel}/${name}` : name, name, isImage: at.isImageName(name) };
}

// Images of drawings (lib/drawing.mjs "Embedded Files"): an image of the vault
// read as a data: URL for the editor, and an image the editor holds written to
// the attachments of `noteDir`. Images only, the vault's paths checked.
const DRAW_IMAGE = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/gif': '.gif', 'image/webp': '.webp', 'image/svg+xml': '.svg' };
function attachReadImage(rel) {
  const abs = attachAbs(rel);
  const mime = ATTACH_MIME[path.extname(abs).toLowerCase()];
  if (!mime || !mime.startsWith('image/')) throw new Error('Not an image');
  if (fs.statSync(abs).size > at.MAX_ATTACH_BYTES) throw new Error('File too large (50 MB max)');
  return { mimeType: mime, dataURL: `data:${mime};base64,${fs.readFileSync(abs).toString('base64')}` };
}
function attachWriteImage(noteDir, name, dataURL) {
  const m = /^data:(image\/(?:png|jpeg|gif|webp|svg\+xml));base64,([A-Za-z0-9+/=]+)$/.exec(String(dataURL || ''));
  if (!m) throw new Error('Not an image');
  const bytes = Buffer.from(m[2], 'base64');
  if (bytes.length > at.MAX_ATTACH_BYTES) throw new Error('File too large (50 MB max)');
  const ext = DRAW_IMAGE[m[1]];
  const base = String(name || 'Pasted Image').replace(/\.[^.]*$/, '');
  const dirRel = attachDirRel(noteDir);
  const dirAbs = attachDirAbs(noteDir);
  const file = uniqueAttachName(`${base}${ext}`, dirAbs);
  writeFileAtomic(checkedVaultPath(path.join(dirAbs, file)), bytes);
  return { rel: dirRel ? `${dirRel}/${file}` : file, name: file, isImage: true };
}

function attachAddFiles(paths, noteDir) {
  const out = [];
  for (const p of (Array.isArray(paths) ? paths : [])) {
    if (typeof p !== 'string' || !p) continue;
    out.push(copyIntoAttachments(p, path.basename(p), noteDir));
  }
  return out;
}

// Since Electron 43 a dialog without defaultPath always opens in Downloads and
// the OS no longer restores the last folder. Keep the old behaviour: start in
// the folder the user last picked (Documents until then).
let lastDialogDir = null;
function dialogPath(fileName = '') {
  return path.join(lastDialogDir || (process.mas ? path.join(realHome(), 'Documents') : app.getPath('documents')), fileName);
}
function rememberDialogDir(filePath) {
  if (filePath) lastDialogDir = path.dirname(filePath);
}

async function attachPick(noteDir) {
  const res = await dialog.showOpenDialog({ title: 'Attach Files', defaultPath: dialogPath(), properties: ['openFile', 'multiSelections'] });
  if (res.canceled || !res.filePaths.length) return { canceled: true };
  rememberDialogDir(res.filePaths[0]);
  return { files: attachAddFiles(res.filePaths, noteDir) };
}

// The first image on the clipboard as PNG bytes, or null. Electron 44 replaced
// clipboard.readImage() with the W3C-style async clipboard.read(); other image
// types (e.g. TIFF from some macOS apps) are converted to PNG.
async function readClipboardPng() {
  for (const item of await clipboard.read()) {
    const type = item.types.find((t) => t.startsWith('image/'));
    if (!type) continue;
    const bytes = Buffer.from(await (await item.getType(type)).arrayBuffer());
    if (type === 'image/png') return bytes;
    const img = nativeImage.createFromBuffer(bytes);
    return img.isEmpty() ? null : img.toPNG();
  }
  return null;
}

// Save the clipboard image (if any) into the note's attachment folder with a
// dated name.
async function attachPaste(noteDir) {
  const png = await readClipboardPng();
  if (!png) return { error: 'No image on the clipboard' };
  const now = new Date();
  const p2 = (n) => String(n).padStart(2, '0');
  const stamp = `${now.getFullYear()}-${p2(now.getMonth() + 1)}-${p2(now.getDate())} ${p2(now.getHours())}${p2(now.getMinutes())}${p2(now.getSeconds())}`;
  const dirRel = attachDirRel(noteDir);
  const dirAbs = attachDirAbs(noteDir);
  const name = uniqueAttachName(`Pasted image ${stamp}.png`, dirAbs);
  fs.writeFileSync(path.join(dirAbs, name), png);
  return { rel: dirRel ? `${dirRel}/${name}` : name, name, isImage: true };
}

// The fixed attachment folder whose unused files can be cleaned up, or null.
// Never the vault root or per-note folders: those hold the user's other files.
function cleanableAttachDir() {
  const L = layout();
  return !L.relative && L.attachments ? L.attachments : null;
}

// File names directly in that folder.
function eklerNames() {
  const dir = cleanableAttachDir();
  if (!dir || !isDir(safeAbs(dir))) return [];
  return fs.readdirSync(safeAbs(dir), { withFileTypes: true })
    .filter((e) => e.isFile() && !e.name.startsWith('.'))
    .map((e) => e.name);
}

function attachUnused() {
  const names = eklerNames();
  const contents = collectNotes().map((n) => n.content);
  return at.unusedAttachments(names, contents);
}



function relOf(abs) { return np.relFromAbs(notesRoot(), abs); }

// --- file recovery ---------------------------------------------------------
// Past versions of notes (lib/history.mjs), per vault, in
// <userData>/history/<hash of the vault path>/ — never in the vault itself.
const histories = new Map();
function history() {
  const root = notesRoot();
  if (!histories.has(root)) {
    const id = crypto.createHash('sha1').update(root).digest('hex').slice(0, 16);
    histories.set(root, createHistory(path.join(app.getPath('userData'), 'history', id)));
  }
  return histories.get(root);
}
// `abs` is about to be overwritten: keep its current text as a version.
function keepBefore(abs, opts) {
  const old = readIfFile(abs);
  if (old != null) history().before(relOf(abs), old, opts);
}
// Every note under `abs` (a note or a folder) is about to be deleted.
function keepDeleted(abs) {
  let st;
  try { st = fs.statSync(abs); } catch { return; }
  if (st.isFile()) { if (abs.endsWith('.md')) { const text = readIfFile(abs); if (text != null) history().deleted(relOf(abs), text); } return; }
  let entries = [];
  try { entries = fs.readdirSync(abs, { withFileTypes: true }); } catch { return; }
  for (const e of entries) if (!e.isSymbolicLink()) keepDeleted(path.join(abs, e.name));
}
function historyList(rel) { safeAbs(rel); return history().list(rel); }
function historyGet(rel, t) { safeAbs(rel); return history().get(rel, Number(t)); }
// Put a past version back; what was there becomes a version first.
function historyRestore(rel, t) {
  const content = historyGet(rel, t);
  if (content == null) throw new Error('That version is no longer kept');
  const abs = safeAbs(rel);
  keepBefore(abs, { force: true });
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  writeFileAtomic(abs, content);
  return { rel, mtime: fs.statSync(abs).mtimeMs };
}
function historyDeleted() {
  return history().deletedNotes((rel) => { try { return fs.existsSync(safeAbs(rel)); } catch { return true; } });
}
// Bring a deleted note back: at its old place, or beside it under a free name.
function historyRestoreDeleted(rel, t) {
  const content = historyGet(rel, t);
  if (content == null) throw new Error('That version is no longer kept');
  let abs = safeAbs(rel);
  if (fs.existsSync(abs)) {
    const dir = path.dirname(abs);
    const unique = np.resolveUniqueName(np.titleFromFile(path.basename(rel)), new Set(siblingNames(dir, false)));
    abs = path.join(dir, `${unique}.md`);
  }
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  writeFileAtomic(abs, content);
  return { rel: relOf(abs) };
}
function isDescendantRel(ancestor, other) {
  if (!ancestor) return Boolean(other);
  return other === ancestor || other.startsWith(`${ancestor}/`);
}

// Sibling base names in a folder (note titles, or subfolder names when dirs).
function siblingNames(folderAbs, dirs) {
  try {
    return fs.readdirSync(folderAbs, { withFileTypes: true })
      .filter((e) => (e.name.startsWith('.') ? false : (dirs ? e.isDirectory() : (e.isFile() && e.name.toLowerCase().endsWith('.md')))))
      .map((e) => (dirs ? e.name : e.name.replace(/\.md$/i, '')));
  } catch { return []; }
}

// Walk the whole vault (never following symlinks), returning flat folders+notes.
function walkVault() {
  ensureNotesDirs();
  const hidden = hiddenAttachmentsFolder(layout());
  const folders = []; const notes = []; const bases = []; const canvases = [];
  const walk = (absDir, rel) => {
    let entries;
    try { entries = fs.readdirSync(absDir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.name.startsWith('.') || e.isSymbolicLink()) continue;
      if (!rel && e.name === hidden && e.isDirectory()) continue; // the attachments folder
      const childRel = rel ? `${rel}/${e.name}` : e.name;
      const childAbs = path.join(absDir, e.name);
      if (e.isDirectory()) { folders.push({ rel: childRel }); walk(childAbs, childRel); }
      else if (e.isFile() && e.name.toLowerCase().endsWith('.md')) {
        let st; try { st = fs.statSync(childAbs); } catch { continue; }
        notes.push({ rel: childRel, mtime: st.mtimeMs, ctime: st.birthtimeMs || st.ctimeMs, size: st.size });
      } else if (e.isFile() && e.name.toLowerCase().endsWith('.base')) {
        // Obsidian Bases: shown in the tree and opened as a view, not a note.
        let st; try { st = fs.statSync(childAbs); } catch { continue; }
        bases.push({ rel: childRel, mtime: st.mtimeMs });
      } else if (e.isFile() && e.name.toLowerCase().endsWith('.canvas')) {
        // Obsidian Canvas files: shown in the tree and opened as a board.
        let st; try { st = fs.statSync(childAbs); } catch { continue; }
        canvases.push({ rel: childRel, mtime: st.mtimeMs });
      }
    }
  };
  walk(notesRoot(), '');
  return { folders, notes, bases, canvases };
}

function readNoteRel(rel) {
  const abs = safeAbs(rel);
  try { return { rel, content: fs.readFileSync(abs, 'utf8'), mtime: fs.statSync(abs).mtimeMs }; }
  catch (err) { if (err.code === 'ENOENT') return null; throw err; }
}


function writeNoteRel(rel, content, base) {
  const abs = safeAbs(rel);
  const r = saveFromEditor(abs, content, base);
  return { rel, mtime: fs.statSync(abs).mtimeMs, ...r };
}

function createNote(parentRel, name) {
  const folderAbs = safeAbs(parentRel || '');
  fs.mkdirSync(folderAbs, { recursive: true });
  const unique = np.resolveUniqueName(np.sanitizeTitle(name || 'Untitled'), new Set(siblingNames(folderAbs, false)));
  const rel = relOf(path.join(folderAbs, `${unique}.md`));
  writeFileAtomic(safeAbs(rel), '');
  return { rel };
}

function createFolder(parentRel, name) {
  const folderAbs = safeAbs(parentRel || '');
  fs.mkdirSync(folderAbs, { recursive: true });
  const unique = np.resolveUniqueName(np.sanitizeTitle(name || 'New Folder'), new Set(siblingNames(folderAbs, true)));
  const rel = relOf(path.join(folderAbs, unique));
  fs.mkdirSync(safeAbs(rel));
  return { rel };
}

// Read every note's current content (keyed by its pre-change rel), so links can
// be resolved against the vault as it is BEFORE a rename/move.
// The vault's notes with their text (lib/vault-cache.mjs): only notes whose
// time or size changed are read again; the cache is saved under
// <userData>/index/ a few seconds after a change and at quit, and loaded at
// start, so a large vault is not read file by file each time.
let vcache = null;
let vcacheRoot = null;
let vcacheTimer = null;
function vaultCache() {
  const root = notesRoot();
  if (!vcache || vcacheRoot !== root) {
    saveVaultCache();
    const id = crypto.createHash('sha1').update(root).digest('hex').slice(0, 16);
    vcache = createVaultCache({
      file: path.join(app.getPath('userData'), 'index', `${id}.json`),
      // Read only paths that really are in the vault (no symlink out of it).
      read: (abs) => fs.readFileSync(checkedVaultPath(abs), 'utf8'),
    });
    vcache.load();
    vcacheRoot = root;
  }
  return vcache;
}
function saveVaultCache() {
  clearTimeout(vcacheTimer); vcacheTimer = null;
  try { if (vcache) vcache.save(); } catch { /* a cache: best effort */ }
}
// Bring the cache up to date with the files; returns what changed after `since`.
function syncVault(since = -1) {
  const { notes } = walkVault();
  const c = vaultCache();
  // walkVault never follows a symlink, so these paths are in the vault; the
  // real-path check runs in read(), for the files that are read.
  const root = notesRoot();
  const listing = notes.map((n) => ({ ...n, abs: np.vaultPath(root, n.rel) }));
  const { read, removed } = c.refresh(listing);
  if ((read || removed) && !vcacheTimer) vcacheTimer = setTimeout(saveVaultCache, 5000);
  return c.since(since);
}
function collectNotes() {
  syncVault();
  return vaultCache().all();
}

// After `oldRel` became `newRel`, rewrite inbound links across the vault and
// write the changed files atomically. Returns how many links were updated and
// how many could not be (so the UI can report a partial failure).
function applyLinkRewrite(before, oldRel, newRel) {
  bookmarksFollow(oldRel, newRel);
  const { files } = lk.rewriteVaultLinks({ notes: before, oldRel, newRel });
  let linksUpdated = 0;
  let linksFailed = 0;
  for (const f of files) {
    try { keepBefore(safeAbs(f.rel)); writeFileAtomic(safeAbs(f.rel), f.content); linksUpdated += f.count; }
    catch { linksFailed += f.count; }
  }
  return { linksUpdated, linksFailed };
}

function renameNoteRel(rel, newName) {
  const abs = mutationAbs(rel, 'note');
  const folderAbs = path.dirname(abs);
  const current = np.titleFromFile(path.basename(rel));
  const existing = siblingNames(folderAbs, false).filter((t) => t.toLowerCase() !== current.toLowerCase());
  const unique = np.resolveUniqueName(np.sanitizeTitle(newName), new Set(existing));
  const toRel = relOf(path.join(folderAbs, `${unique}.md`));
  if (toRel === rel) return { rel: toRel, linksUpdated: 0, linksFailed: 0 };
  const before = collectNotes();
  fs.renameSync(abs, safeAbs(toRel));
  history().moved(rel, toRel);
  return { rel: toRel, ...applyLinkRewrite(before, rel, toRel) };
}

function renameFolder(rel, newName) {
  if (isGunlukRoot(rel)) throw new Error('The daily notes folder cannot be renamed');
  const abs = mutationAbs(rel, 'folder');
  const parentAbs = path.dirname(abs);
  const current = path.basename(rel);
  const existing = siblingNames(parentAbs, true).filter((n) => n.toLowerCase() !== current.toLowerCase());
  const unique = np.resolveUniqueName(np.sanitizeTitle(newName), new Set(existing));
  const toRel = relOf(path.join(parentAbs, unique));
  if (toRel === rel) return { rel: toRel, linksUpdated: 0, linksFailed: 0 };
  const before = collectNotes();
  fs.renameSync(abs, safeAbs(toRel));
  history().moved(rel, toRel);
  return { rel: toRel, ...applyLinkRewrite(before, rel, toRel) };
}

function moveEntry(srcRel, destFolderRel) {
  if (isGunlukRoot(srcRel)) throw new Error('The daily notes folder cannot be moved');
  const srcAbs = mutationAbs(srcRel, fs.lstatSync(safeAbs(srcRel)).isDirectory() ? 'folder' : 'note');
  const isFolder = fs.statSync(srcAbs).isDirectory();
  const dest = destFolderRel || '';
  const srcParent = srcRel.includes('/') ? srcRel.slice(0, srcRel.lastIndexOf('/')) : '';
  if (srcParent === dest) return { rel: srcRel }; // already there
  if (isFolder && (dest === srcRel || isDescendantRel(srcRel, dest))) throw new Error('A folder cannot be moved into itself');
  const destAbs = safeAbs(dest);
  fs.mkdirSync(destAbs, { recursive: true });
  const base = isFolder ? path.basename(srcRel) : np.titleFromFile(path.basename(srcRel));
  const unique = np.resolveUniqueName(base, new Set(siblingNames(destAbs, isFolder)));
  const toRel = relOf(path.join(destAbs, isFolder ? unique : `${unique}.md`));
  const before = collectNotes();
  fs.renameSync(srcAbs, safeAbs(toRel));
  history().moved(srcRel, toRel);
  return { rel: toRel, ...applyLinkRewrite(before, srcRel, toRel) };
}





// --- export -------------------------------------------------------------

async function exportMarkdown(title, content) {
  const res = await dialog.showSaveDialog({
    title: 'Export as Markdown',
    defaultPath: dialogPath(np.exportFileName(title, 'md')),
    filters: [{ name: 'Markdown', extensions: ['md'] }],
  });
  if (res.canceled || !res.filePath) return { canceled: true };
  rememberDialogDir(res.filePath);
  fs.writeFileSync(res.filePath, String(content ?? ''), 'utf8');
  return { ok: true, path: res.filePath };
}

async function exportPDF(title, src, noteDir = '', html = null) {
  const res = await dialog.showSaveDialog({
    title: 'Export as PDF',
    defaultPath: dialogPath(np.exportFileName(title, 'pdf')),
    filters: [{ name: 'PDF', extensions: ['pdf'] }],
  });
  if (res.canceled || !res.filePath) return { canceled: true };
  rememberDialogDir(res.filePath);
  const win = new BrowserWindow({
    show: false, width: 820, height: 1040,
    webPreferences: { contextIsolation: true, sandbox: true, offscreen: false },
  });
  try {
    await loadPage(win, 'src/export.html');
    const files = vaultFiles();
    // Wait for the module to define __renderNote, then render.
    await win.webContents.executeJavaScript(`new Promise((resolve) => {
      const go = () => { if (window.__renderNote) { window.__renderNote(${JSON.stringify(title)}, ${JSON.stringify(src)}, ${JSON.stringify(files)}, ${JSON.stringify(String(noteDir || ''))}, ${JSON.stringify(typeof html === 'string' ? html : null)}); resolve(true); } else setTimeout(go, 10); };
      go();
    })`);
    const pdf = await win.webContents.printToPDF({
      pageSize: 'A4',
      printBackground: true,
      margins: { top: 0.79, bottom: 0.79, left: 0.79, right: 0.79 },
    });
    fs.writeFileSync(res.filePath, pdf);
    return { ok: true, path: res.filePath };
  } finally {
    win.destroy();
  }
}

// --- the sandbox window ---
// Note scripts (```dataviewjs) and Mermaid diagrams run in a hidden window of
// their own (src/sandbox.html): sandboxed, no preload, a session that cancels
// every request except the sandbox page's own files, and no permissions. For a
// script the renderer sends a snapshot of the vault's pages (only when it
// changed) and gets back render ops; for a diagram it gets SVG text.
const DVJS_TIMEOUT_MS = 5000;
let dvjs = null; // { win, ready }

function dvjsAllowed(url) {
  const devUrl = process.env.ELECTRON_RENDERER_URL;
  if (!app.isPackaged && devUrl && url.startsWith(devUrl)) return true;
  if (!url.startsWith('file:')) return false;
  try { return np.isInside(path.join(__dirname, '../renderer'), fileURLToPath(url)); } catch { return false; }
}

function dvjsWindow() {
  if (dvjs && !dvjs.win.isDestroyed()) return dvjs.ready;
  const ses = session.fromPartition('mufka-dvjs');
  ses.webRequest.onBeforeRequest((details, cb) => cb({ cancel: !dvjsAllowed(details.url) }));
  ses.setPermissionRequestHandler((_wc, _perm, cb) => cb(false));
  ses.setPermissionCheckHandler(() => false);
  const win = new BrowserWindow({
    show: false, width: 400, height: 300,
    webPreferences: { session: ses, contextIsolation: true, sandbox: true, nodeIntegration: false, images: false, webgl: false, spellcheck: false },
  });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  const ready = loadPage(win, 'src/sandbox.html').then(() => win.webContents.executeJavaScript(`new Promise((resolve) => {
    const go = () => (window.__dvjs && window.__mermaid ? resolve(true) : setTimeout(go, 10));
    go();
  })`));
  dvjs = { win, ready };
  return ready;
}

function dvjsStop() {
  if (!dvjs) return;
  const { win } = dvjs;
  dvjs = null;
  if (!win.isDestroyed()) {
    try { win.webContents.forcefullyCrashRenderer(); } catch { /* already gone */ }
    win.destroy();
  }
}

// One job at a time: a script that hangs is stopped alone, and the ones
// after it run in a fresh sandbox.
let dvjsQueue = Promise.resolve();
function sandboxJob(fn) {
  const run = dvjsQueue.then(fn);
  dvjsQueue = run.catch(() => {});
  return run;
}
const runDataviewJs = (payload) => sandboxJob(() => runDataviewJsNow(payload));

const MERMAID_TIMEOUT_MS = 10000;
const MERMAID_MAX = 50000;
function renderMermaid(code) {
  const src = String(code || '');
  if (src.length > MERMAID_MAX) return Promise.resolve({ error: 'This diagram is too long to draw' });
  return sandboxJob(async () => {
    await dvjsWindow();
    const win = dvjs.win;
    let timer;
    const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve('timeout'), MERMAID_TIMEOUT_MS); });
    const res = await Promise.race([win.webContents.executeJavaScript(`window.__mermaid(${JSON.stringify(src)}, ${nativeTheme.shouldUseDarkColors})`), timeout]).finally(() => clearTimeout(timer));
    if (res === 'timeout') { dvjsStop(); return { error: 'The diagram took too long to draw' }; }
    return res && typeof res === 'object' ? { svg: typeof res.svg === 'string' ? res.svg : undefined, error: res.error ? String(res.error) : undefined } : { error: 'The diagram could not be drawn' };
  });
}

async function runDataviewJsNow(payload) {
  const p = payload && typeof payload === 'object' ? payload : {};
  const job = {
    version: String(p.version || ''),
    snapshot: p.snapshot && typeof p.snapshot === 'object' ? p.snapshot : null,
    code: String(p.code || ''),
    thisRel: String(p.thisRel || ''),
  };
  await dvjsWindow();
  const win = dvjs.win;
  let timer;
  const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve('timeout'), DVJS_TIMEOUT_MS); });
  const res = await Promise.race([win.webContents.executeJavaScript(`window.__dvjs(${JSON.stringify(job)})`), timeout]).finally(() => clearTimeout(timer));
  if (res === 'timeout') {
    dvjsStop();
    return { ops: [], error: `The script ran for more than ${DVJS_TIMEOUT_MS / 1000} seconds and was stopped` };
  }
  return res;
}


function registerFontProtocol() {
  protocol.handle(FONT_SCHEME, (request) => fontResponse(request.url, path.join(__dirname, '../renderer/excalidraw')));
}

function registerAttachProtocol() {
  protocol.handle(ATTACH_SCHEME, (request) => attachResponse(request.url));
}

// --- Wispr Flow connection -------------------------------------------------
// Mufka is a client of Wispr Flow's read-only MCP server. Signing in happens in
// the default browser (OAuth: dynamic client registration + PKCE); the browser
// returns to a one-shot server on 127.0.0.1. The registration and the tokens
// are stored encrypted with safeStorage (a key in the macOS Keychain) and never
// reach the renderer. All network use is here, in main, and only after the
// user connects.

// Sign-ins (tokens) live in userData/<name>.bin: JSON encrypted with
// safeStorage, whose key is in the macOS Keychain.
function secretPath(name) { return path.join(app.getPath('userData'), name); }
function secretRead(name) {
  try {
    return JSON.parse(safeStorage.decryptString(Buffer.from(fs.readFileSync(secretPath(name), 'utf8'), 'base64'))) || {};
  } catch { return {}; }
}
function secretWrite(name, state) {
  if (!safeStorage.isEncryptionAvailable()) throw new Error('The system did not allow Mufka to encrypt the sign-in');
  fs.mkdirSync(app.getPath('userData'), { recursive: true });
  writeFileAtomic(secretPath(name), safeStorage.encryptString(JSON.stringify(state)).toString('base64'));
}
function secretPatch(name, patch) {
  const next = { ...secretRead(name), ...patch };
  for (const k of Object.keys(next)) if (next[k] === undefined) delete next[k];
  secretWrite(name, next);
}

const WISPR_FILE = 'wispr.bin';
function wisprPath() { return secretPath(WISPR_FILE); }
function wisprRead() { return secretRead(WISPR_FILE); }
function wisprPatch(patch) { secretPatch(WISPR_FILE, patch); }

// The SDK drives discovery, registration, PKCE, token exchange and refresh
// through this provider. `onRedirect` opens the sign-in page; outside of
// "Connect" there is nobody to sign in, so it fails instead.
function wisprProvider(redirectUrl, state, onRedirect) {
  let verifier = null;
  return {
    get redirectUrl() { return redirectUrl; },
    get clientMetadata() { return wp.clientMetadata(redirectUrl); },
    state: () => state,
    clientInformation: () => { const s = wisprRead(); return s.redirectUrl === redirectUrl ? s.client : undefined; },
    saveClientInformation: (client) => wisprPatch({ client, redirectUrl }),
    tokens: () => wisprRead().tokens,
    saveTokens: (tokens) => wisprPatch({ tokens }),
    redirectToAuthorization: (url) => onRedirect(url),
    saveCodeVerifier: (v) => { verifier = v; },
    codeVerifier: () => { if (!verifier) throw new Error('No sign-in in progress'); return verifier; },
    invalidateCredentials: (scope) => {
      if (scope === 'all' || scope === 'client') wisprPatch({ client: undefined, tokens: undefined });
      else if (scope === 'tokens') wisprPatch({ tokens: undefined });
    },
  };
}

let wisprSignIn = null; // { cancel }

// One-shot loopback server on 127.0.0.1 (the port of the last sign-in when it
// is free, so the registered redirect stays valid; else any free port).
function wisprListen(port, host = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    const server = http.createServer();
    server.once('error', (err) => {
      if (port && err.code === 'EADDRINUSE') wisprListen(0, host).then(resolve, reject);
      else reject(err);
    });
    server.listen(port || 0, host, () => resolve(server));
  });
}

async function wisprConnect() {
  if (wisprSignIn) throw new Error('Already signing in');
  const saved = wisprRead();
  const server = await wisprListen(saved.port);
  const port = server.address().port;
  const redirectUrl = wp.redirectUrlFor(port);
  const state = crypto.randomBytes(16).toString('hex');
  let cancel;
  const code = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Sign-in took too long; try again')), wp.SIGN_IN_TIMEOUT_MS);
    cancel = () => { clearTimeout(timer); reject(new Error('cancelled')); };
    server.on('request', (req, res) => {
      const r = wp.parseCallback(req.url, state);
      if (!r) { res.writeHead(404); res.end(); return; }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(wp.callbackPage(r.ok));
      clearTimeout(timer);
      if (r.ok) resolve(r.code); else reject(new Error(r.error));
    });
  });
  code.catch(() => {});
  wisprSignIn = { cancel };
  try {
    const provider = wisprProvider(redirectUrl, state, (url) => {
      if (!/^https:\/\//.test(url.href)) throw new Error('Unexpected sign-in address');
      shell.openExternal(url.href);
    });
    let result = await auth(provider, { serverUrl: wp.MCP_URL });
    if (result !== 'AUTHORIZED') {
      result = await auth(provider, { serverUrl: wp.MCP_URL, authorizationCode: await code });
      if (result !== 'AUTHORIZED') throw new Error('Wispr Flow did not authorize Mufka');
    }
    wisprPatch({ port, redirectUrl });
    const account = await wisprAccount();
    wisprSync().catch(() => {});
    return { ok: true, account };
  } catch (err) {
    if (err.message === 'cancelled') return { cancelled: true };
    throw err;
  } finally {
    wisprSignIn = null;
    server.close();
  }
}

// Run `fn(client)` on a fresh MCP session with the stored sign-in. When the
// tokens are gone and cannot be refreshed, the user has to connect again.
async function wisprSession(fn) {
  const s = wisprRead();
  if (!s.tokens) throw new Error('Wispr Flow is not connected');
  const provider = wisprProvider(s.redirectUrl, null, () => {
    wisprPatch({ tokens: undefined });
    throw new Error('Wispr Flow signed Mufka out; connect again in Settings');
  });
  const client = new Client({ name: 'Mufka', version: app.getVersion() });
  await client.connect(new StreamableHTTPClientTransport(new URL(wp.MCP_URL), { authProvider: provider }));
  try { return await fn(client); } finally { await client.close().catch(() => {}); }
}

// Who is signed in, and which tools the server offers (kept, without any
// content, so imports can follow the server's own descriptions).
async function wisprAccount() {
  return wisprSession(async (client) => {
    const { tools } = await client.listTools();
    const summary = tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema }));
    fs.writeFileSync(path.join(app.getPath('userData'), 'wispr-tools.json'), JSON.stringify(summary, null, 2));
    const tool = wp.findTool(tools, /account/i);
    const name = tool ? wp.accountName(await client.callTool({ name: tool.name, arguments: {} })) : '';
    wisprPatch({ account: name || 'Wispr Flow account', tools: tools.map((t) => t.name) });
    return name || 'Wispr Flow account';
  });
}

// --- Wispr Flow meetings → notes ---
// Every finalized meeting becomes a note in <vault>/Meetings. What was imported
// is remembered per vault in wispr-sync.json (ids, note paths, a hash of what
// Mufka wrote — no content), so a later change in Wispr updates the note, but
// a note the user edited or deleted is left alone.

function wisprSyncPath() { return path.join(app.getPath('userData'), 'wispr-sync.json'); }
function wisprSyncRead() { try { return JSON.parse(fs.readFileSync(wisprSyncPath(), 'utf8')) || {}; } catch { return {}; } }
function wisprSyncWrite(s) { writeFileAtomic(wisprSyncPath(), JSON.stringify(s, null, 2)); }
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');

async function wisprCall(client, name, args) {
  const r = await client.callTool({ name, arguments: args });
  const data = wp.resultData(r);
  if (r.isError || !data) throw new Error(wp.resultText(r).slice(0, 200) || `Wispr Flow could not answer ${name}`);
  return data;
}

// get_meeting with its notes and transcript read to the end (they come in
// ranges of up to 40,000 characters).
async function wisprMeeting(client, id) {
  const first = await wisprCall(client, 'get_meeting', { meeting_id: id, view_content: { char_limit: 40000 }, view_transcript: { char_limit: 40000 } });
  const whole = async (field, view, start) => {
    let { text, next } = wp.splitTruncated(first[field]);
    for (let i = 0; next != null && i < 100; i++) {
      const more = wp.splitTruncated((await wisprCall(client, 'get_meeting', { meeting_id: id, [view]: { start_char: next, char_limit: 40000 } }))[field]);
      text += more.text;
      next = more.next;
    }
    return text;
  };
  return { ...first, content: await whole('content', 'view_content'), transcript: await whole('transcript', 'view_transcript') };
}

let wisprSyncing = null;
let wisprLastError = null;

function wisprSync() {
  if (wisprSyncing) return wisprSyncing;
  wisprSyncing = (async () => {
    const all = wisprSyncRead();
    const root = notesRoot();
    const st = (all.vaults ||= {})[root] ||= { meetings: {} };
    let created = 0; let updated = 0;
    try {
      await wisprSession(async (client) => {
        const meetings = [];
        let cursor;
        for (let page = 0; page < 10; page++) {
          const d = await wisprCall(client, 'search_meetings', { limit: 100, ...(cursor ? { cursor } : {}) });
          meetings.push(...(Array.isArray(d.meetings) ? d.meetings : []));
          if (!d.has_more || !d.next_cursor) break;
          cursor = d.next_cursor;
        }
        for (const m of meetings) {
          const known = st.meetings[m.id];
          const disk = {};
          if (known) {
            const note = readNoteRel(known.rel);
            if (!note) disk.missing = true;
            else disk.edited = sha(note.content) !== known.hash;
          }
          const action = wp.syncAction(m, known, disk);
          if (action !== 'create' && action !== 'update') continue;
          const full = await wisprMeeting(client, m.id);
          const text = wp.meetingNote({ ...m, ...full });
          const rel = action === 'create' ? createNote(wp.MEETINGS_FOLDER, wp.meetingTitle(full)).rel : known.rel;
          writeNoteRel(rel, text);
          st.meetings[m.id] = { rel, modified: m.modified_at || '', hash: sha(text) };
          wisprSyncWrite(all); // keep what is done if a later meeting fails
          if (action === 'create') created++; else updated++;
        }
      });
      wisprLastError = null;
    } catch (err) {
      wisprLastError = err.message;
      throw err;
    } finally {
      st.lastSync = new Date().toISOString();
      wisprSyncWrite(all);
    }
    if (created || updated) {
      for (const w of BrowserWindow.getAllWindows()) {
        w.webContents.send('notes:changed');
        w.webContents.send('wispr:synced', { created, updated, folder: wp.MEETINGS_FOLDER });
      }
    }
    return { created, updated, folder: wp.MEETINGS_FOLDER };
  })().finally(() => { wisprSyncing = null; });
  return wisprSyncing;
}

// While connected: shortly after launch, then every 15 minutes. Quiet on
// failure (the error shows in Settings).
let wisprTimer = null;
function wisprSchedule() {
  clearInterval(wisprTimer);
  const tick = () => { if (wisprRead().tokens) wisprSync().catch(() => {}); };
  setTimeout(tick, 5000);
  wisprTimer = setInterval(tick, wp.SYNC_EVERY_MS);
}

function wisprStatus() {
  const s = wisprRead();
  const v = (wisprSyncRead().vaults || {})[notesRoot()] || {};
  return {
    connected: Boolean(s.tokens),
    account: s.account || null,
    signingIn: Boolean(wisprSignIn),
    syncing: Boolean(wisprSyncing),
    lastSync: v.lastSync || null,
    lastError: wisprLastError,
    imported: Object.keys(v.meetings || {}).length,
    folder: wp.MEETINGS_FOLDER,
  };
}

// Forget the sign-in on this Mac (Wispr Flow offers no revocation endpoint;
// the access can also be removed in Wispr Flow's own settings).
function wisprDisconnect() {
  if (wisprSignIn) wisprSignIn.cancel();
  fs.rmSync(wisprPath(), { force: true });
  fs.rmSync(path.join(app.getPath('userData'), 'wispr-tools.json'), { force: true });
  return { ok: true };
}

// --- calendars: Microsoft (Outlook, Teams) and Google -----------------------
// Read-only. Each provider: OAuth 2.0 authorization code + PKCE in the
// default browser, back to a one-shot server on loopback, `state` checked;
// only calendar read access is requested. Tokens live in calendars.bin
// (encrypted), are refreshed here, and never reach the renderer. Events are
// read for the weeks the Planner shows and cached for a few minutes.

const CAL_FILE = 'calendars.bin';
const PROVIDERS = {
  microsoft: {
    name: 'Microsoft',
    clientId: () => process.env.MUFKA_MS_CLIENT_ID || cal.MS_CLIENT_ID,
    secret: () => '',
    host: 'localhost', // Microsoft ignores the port of http://localhost
    authorizeUrl: (o) => cal.msAuthorizeUrl(o),
    tokenUrl: `${cal.MS_AUTHORITY}/token`,
    scopes: cal.MS_SCOPES,
    apiBase: `${cal.GRAPH}/`,
  },
  google: {
    name: 'Google',
    clientId: () => process.env.MUFKA_GOOGLE_CLIENT_ID || import.meta.env.MAIN_VITE_GOOGLE_CLIENT_ID || '',
    secret: () => process.env.MUFKA_GOOGLE_CLIENT_SECRET || import.meta.env.MAIN_VITE_GOOGLE_CLIENT_SECRET || '',
    host: '127.0.0.1', // Google's loopback redirect for desktop apps
    authorizeUrl: (o) => cal.googleAuthorizeUrl(o),
    tokenUrl: cal.GOOGLE_TOKEN,
    scopes: cal.GOOGLE_SCOPES,
    apiBase: `${cal.GOOGLE_API}/`,
  },
};
function provider(id) {
  const p = PROVIDERS[id];
  if (!p) throw new Error('Unknown calendar provider');
  return p;
}
const calState = (id) => secretRead(CAL_FILE)[id] || {};
const calPatch = (id, patch) => {
  const next = { ...calState(id), ...patch };
  for (const k of Object.keys(next)) if (next[k] === undefined) delete next[k];
  secretPatch(CAL_FILE, { [id]: next });
};

async function calToken(id, params) {
  const p = provider(id);
  const body = new URLSearchParams({ client_id: p.clientId(), ...params });
  if (id === 'microsoft') body.set('scope', p.scopes.join(' '));
  if (p.secret()) body.set('client_secret', p.secret());
  const res = await net.fetch(p.tokenUrl, {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: body.toString(),
  });
  const j = await res.json().catch(() => ({}));
  if (!res.ok || !j.access_token) {
    const err = new Error(String(j.error_description || j.error || `${p.name} sign-in failed (HTTP ${res.status})`).split('\n')[0].slice(0, 200));
    err.code = j.error;
    throw err;
  }
  return { access_token: j.access_token, refresh_token: j.refresh_token, expires_at: Date.now() + (Number(j.expires_in || 3600) - 120) * 1000 };
}

// A valid access token, refreshed when it is about to expire. A refused
// refresh (revoked, expired) signs Mufka out of that provider.
async function calAccess(id) {
  const s = calState(id);
  if (!s.tokens) throw new Error(`${provider(id).name} calendar is not connected`);
  if (s.tokens.expires_at > Date.now()) return s.tokens.access_token;
  try {
    const t = await calToken(id, { grant_type: 'refresh_token', refresh_token: s.tokens.refresh_token });
    calPatch(id, { tokens: { ...t, refresh_token: t.refresh_token || s.tokens.refresh_token } });
    return t.access_token;
  } catch (err) {
    if (err.code === 'invalid_grant' || err.code === 'interaction_required') {
      calPatch(id, { tokens: undefined });
      throw new Error(`${provider(id).name} signed Mufka out; connect again in Settings`);
    }
    throw err;
  }
}

// GET JSON from the provider's API; nothing outside its API base is fetched.
async function calGet(id, url, retried = false) {
  if (!url.startsWith(provider(id).apiBase)) throw new Error('blocked');
  const headers = { authorization: `Bearer ${await calAccess(id)}` };
  if (id === 'microsoft') headers.prefer = 'outlook.timezone="UTC"';
  const res = await net.fetch(url, { headers });
  if (res.status === 401 && !retried) {
    const s = calState(id);
    if (s.tokens) calPatch(id, { tokens: { ...s.tokens, expires_at: 0 } });
    return calGet(id, url, true);
  }
  if (!res.ok) throw new Error(`${provider(id).name} calendar could not answer (HTTP ${res.status})`);
  return res.json();
}

// The account's calendars. New ones start shown (for Google: as shown in
// Google Calendar itself); a calendar the user hid stays hidden.
async function calCalendars(id) {
  let list;
  let googleHidden = [];
  if (id === 'microsoft') {
    const j = await calGet(id, `${cal.GRAPH}/me/calendars?$select=id,name,hexColor,color,isDefaultCalendar&$top=100`);
    list = (j.value || []).map((c) => ({ id: c.id, name: c.name, hexColor: c.hexColor, color: c.color, isDefault: Boolean(c.isDefaultCalendar) }));
  } else {
    const j = await calGet(id, `${cal.GCAL}/users/me/calendarList?minAccessRole=reader&maxResults=250`);
    // The primary calendar is named after the account's address: show a name.
    list = (j.items || []).map((c) => ({ id: c.id, name: c.summaryOverride || (c.primary ? 'My calendar' : c.summary || 'Calendar'), hexColor: c.backgroundColor, isDefault: Boolean(c.primary) }));
    googleHidden = (j.items || []).filter((c) => c.selected === false).map((c) => c.id);
  }
  const s = calState(id);
  const known = new Set((s.calendars || []).map((c) => c.id));
  const hidden = new Set([...(s.hidden || []), ...googleHidden.filter((cid) => !known.has(cid))]);
  calPatch(id, { calendars: list, hidden: [...hidden].filter((cid) => list.some((c) => c.id === cid)) });
  return list;
}

const calSignIns = {}; // provider id → { cancel }
async function calConnect(id) {
  const p = provider(id);
  if (!p.clientId()) throw new Error(`${p.name} sign-in is not set up in this copy of Mufka`);
  if (calSignIns[id]) throw new Error('Already signing in');
  const server = await wisprListen(0, p.host);
  const redirectUri = `http://${p.host}:${server.address().port}`;
  const state = crypto.randomBytes(16).toString('hex');
  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  let cancel;
  const code = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Sign-in took too long; try again')), wp.SIGN_IN_TIMEOUT_MS);
    cancel = () => { clearTimeout(timer); reject(new Error('cancelled')); };
    server.on('request', (req, res) => {
      const r = cal.parseMsCallback(req.url, state);
      if (!r) { res.writeHead(404); res.end(); return; }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(cal.callbackPage(r.ok, p.name));
      clearTimeout(timer);
      if (r.ok) resolve(r.code); else reject(new Error(r.error));
    });
  });
  code.catch(() => {});
  calSignIns[id] = { cancel };
  try {
    shell.openExternal(p.authorizeUrl({ clientId: p.clientId(), redirectUri, state, challenge }));
    const tokens = await calToken(id, { grant_type: 'authorization_code', code: await code, redirect_uri: redirectUri, code_verifier: verifier });
    calPatch(id, { tokens });
    if (id === 'microsoft') {
      const me = await calGet(id, `${cal.GRAPH}/me?$select=displayName,userPrincipalName`);
      calPatch(id, { account: me.displayName || me.userPrincipalName || 'Microsoft account' });
    } else {
      const me = await calGet(id, `${cal.GOOGLE_API}/oauth2/v3/userinfo`);
      calPatch(id, { account: me.name || me.email || 'Google account' });
    }
    await calCalendars(id);
    calendarsChanged();
    return { ok: true, account: calState(id).account };
  } catch (err) {
    if (err.message === 'cancelled') return { cancelled: true };
    throw err;
  } finally {
    delete calSignIns[id];
    server.close();
  }
}

const MS_SELECT = 'id,subject,start,end,isAllDay,isCancelled,isOrganizer,showAs,location,onlineMeeting,onlineMeetingUrl,webLink,organizer,attendees,bodyPreview';
const G_FIELDS = 'items(id,status,summary,start,end,location,description,hangoutLink,conferenceData/entryPoints,htmlLink,organizer,attendees(email,displayName,self,resource,responseStatus),transparency),nextPageToken';

async function providerEvents(id, a, b) {
  const s = calState(id);
  const hidden = new Set(s.hidden || []);
  const out = [];
  for (const [i, c] of (s.calendars || []).entries()) {
    if (hidden.has(c.id)) continue;
    if (id === 'microsoft') {
      let url = `${cal.GRAPH}/me/calendars/${encodeURIComponent(c.id)}/calendarView?startDateTime=${a.toISOString()}&endDateTime=${b.toISOString()}&$top=200&$select=${MS_SELECT}`;
      for (let n = 0; url && n < 20; n++) {
        const j = await calGet(id, url);
        for (const ev of j.value || []) { const e = cal.fromGraph(ev, c, i); if (e) out.push(e); }
        url = j['@odata.nextLink'] || null;
      }
    } else {
      let token = '';
      for (let n = 0; n < 20; n++) {
        const q = new URLSearchParams({ timeMin: a.toISOString(), timeMax: b.toISOString(), singleEvents: 'true', orderBy: 'startTime', maxResults: '250', fields: G_FIELDS });
        if (token) q.set('pageToken', token);
        const j = await calGet(id, `${cal.GCAL}/calendars/${encodeURIComponent(c.id)}/events?${q}`);
        for (const ev of j.items || []) { const e = cal.fromGoogle(ev, c, i); if (e) out.push(e); }
        token = j.nextPageToken || '';
        if (!token) break;
      }
    }
  }
  return out;
}

const eventCache = new Map(); // "from|to" → { at, events }

// Events of the shown calendars of every connected provider between two
// instants (at most 62 days). One failing provider does not hide the other.
async function calendarEvents(from, to) {
  const a = new Date(from); const b = new Date(to);
  if (Number.isNaN(+a) || Number.isNaN(+b) || b <= a || b - a > 62 * 864e5) throw new Error('Bad date range');
  const connected = Object.keys(PROVIDERS).filter((id) => calState(id).tokens);
  if (!connected.length) return { events: [], connected: false };
  const key = `${a.toISOString()}|${b.toISOString()}`;
  const hit = eventCache.get(key);
  if (hit && Date.now() - hit.at < 5 * 60 * 1000) return { events: hit.events, connected: true };
  const results = await Promise.allSettled(connected.map((id) => providerEvents(id, a, b)));
  const failed = results.filter((r) => r.status === 'rejected');
  if (failed.length === results.length) {
    if (hit) return { events: hit.events, connected: true, error: failed[0].reason.message };
    throw failed[0].reason;
  }
  const events = results.flatMap((r) => (r.status === 'fulfilled' ? r.value : []));
  eventCache.set(key, { at: Date.now(), events });
  return { events, connected: true, ...(failed.length ? { error: failed[0].reason.message } : {}) };
}

// Tell the windows to drop their events and ask again.
function calendarsChanged() {
  eventCache.clear();
  trayEvents = { day: '', at: 0, events: [], asking: false };
  if (tray) updateTray();
  for (const w of BrowserWindow.getAllWindows()) w.webContents.send('calendar:changed');
}

function calendarStatus() {
  const out = {};
  for (const id of Object.keys(PROVIDERS)) {
    const s = calState(id);
    const hidden = new Set(s.hidden || []);
    out[id] = {
      available: Boolean(provider(id).clientId()),
      connected: Boolean(s.tokens),
      signingIn: Boolean(calSignIns[id]),
      account: s.account || null,
      calendars: (s.calendars || []).map((c, i) => ({ id: c.id, name: c.name, color: cal.calendarColor(c, i), shown: !hidden.has(c.id), isDefault: c.isDefault })),
    };
  }
  return out;
}

function setCalendarShown(id, calId, shown) {
  const s = calState(id);
  if (!(s.calendars || []).some((c) => c.id === calId)) throw new Error('Unknown calendar');
  const hidden = new Set(s.hidden || []);
  if (shown) hidden.delete(calId); else hidden.add(calId);
  calPatch(id, { hidden: [...hidden] });
  calendarsChanged();
  return calendarStatus();
}

async function calRefresh() {
  const errors = [];
  for (const id of Object.keys(PROVIDERS)) {
    if (!calState(id).tokens) continue;
    try { await calCalendars(id); } catch (err) { errors.push(err.message); }
  }
  calendarsChanged();
  return { ...calendarStatus(), ...(errors.length ? { error: errors[0] } : {}) };
}

function calDisconnect(id) {
  provider(id);
  if (calSignIns[id]) calSignIns[id].cancel();
  secretPatch(CAL_FILE, { [id]: undefined });
  calendarsChanged();
  return { ok: true };
}

// Send a menu action to the renderer (export / import / search).
function sendMenu(action) {
  const win = BrowserWindow.getFocusedWindow() || BrowserWindow.getAllWindows()[0];
  if (win) win.webContents.send('menu:action', action);
}

// Application menu. Role items get Electron's standard labels. Undo/redo are
// intentionally left out so Cmd+Z and
// Cmd+F reach the renderer (plan-undo and search), not a native menu role.
function buildMenu() {
  const appName = app.name; // "Mufka"
  const isMac = process.platform === 'darwin';
  const filesApp = isMac ? 'Finder' : 'File Explorer';
  const template = [
    // The app menu is a Mac thing; on Windows Settings and Exit are in File.
    ...(isMac ? [{
      label: appName,
      submenu: [
        { role: 'about' },
        { type: 'separator' },
        { label: 'Settings…', click: () => sendMenu('settings') },
        { type: 'separator' },
        { role: 'services' },
        { type: 'separator' },
        { role: 'hide' },
        { role: 'hideOthers' },
        { role: 'unhide' },
        { type: 'separator' },
        { role: 'quit' },
      ],
    }] : []),
    {
      label: 'File',
      submenu: [
        { label: 'New Note', click: () => sendMenu('new-note') },
        { label: 'New Note from Audio…', click: () => sendMenu('voice-note') },
        { label: 'Quick Note…', accelerator: QUICK_KEY, registerAccelerator: false, click: () => openQuick() },
        // The page handles these keys itself (registerAccelerator: false), so
        // they work wherever the focus is and the menu only shows them.
        { label: 'New Tab', accelerator: 'Alt+CmdOrCtrl+T', registerAccelerator: false, click: () => sendMenu('new-tab') },
        { label: 'Close Tab', accelerator: 'CmdOrCtrl+W', registerAccelerator: false, click: () => sendMenu('close-tab') },
        { label: 'Reopen Closed Tab', click: () => sendMenu('reopen-tab') },
        { type: 'separator' },
        { label: 'Quick Switcher…', click: () => sendMenu('switcher') },
        { label: 'Command Palette…', click: () => sendMenu('commands') },
        { label: 'Open Random Note', click: () => sendMenu('random-note') },
        { type: 'separator' },
        { label: 'Export Plans…', click: () => sendMenu('export') },
        { label: 'Import Plans…', click: () => sendMenu('import') },
        { type: 'separator' },
        { id: 'vault-choose', label: 'Open Notes Folder…', click: () => chooseVault() },
        { id: 'vault-default', label: 'Use Default Notes Folder', enabled: vault.custom, click: () => setVault(null) },
        { label: `Show Notes Folder in ${filesApp}`, click: () => { ensureNotesDirs(); shell.showItemInFolder(notesRoot()); } },
        { type: 'separator' },
        { label: 'Show Unused Attachments', click: () => sendMenu('unused-attachments') },
        ...(isMac ? [] : [{ type: 'separator' }, { label: 'Settings…', accelerator: 'Ctrl+,', click: () => sendMenu('settings') }, { type: 'separator' }, { role: 'quit', label: 'Exit' }]),
      ],
    },
    {
      label: 'Edit',
      submenu: [
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { label: 'Paste as Plain Text', accelerator: 'Shift+CmdOrCtrl+V', click: () => sendMenu('paste-plain') },
        { role: 'selectAll' },
      ],
    },
    {
      label: 'View',
      submenu: [
        { label: 'Planner', click: () => sendMenu('tab:takvim') },
        { label: 'Notes', click: () => sendMenu('tab:notlar') },
        { label: 'Tasks', click: () => sendMenu('tasks') },
        { label: 'Draw', click: () => sendMenu('draw') },
        { label: 'Search', click: () => sendMenu('tab:ara') },
        { type: 'separator' },
        { label: 'Toggle Sidebar', click: () => sendMenu('toggle-sidebar') },
        { label: 'Toggle Right Sidebar', click: () => sendMenu('rightbar') },
        { type: 'separator' },
        { label: 'Back', click: () => sendMenu('nav-back') },
        { label: 'Forward', click: () => sendMenu('nav-forward') },
        { type: 'separator' },
        { label: 'Graph View', click: () => sendMenu('graph') },
        { label: 'Local Graph', click: () => sendMenu('graph-local') },
        { type: 'separator' },
        { role: 'reload' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
      ],
    },
    {
      role: 'windowMenu',
      submenu: isMac ? [{ role: 'minimize' }, { role: 'zoom' }, { role: 'close', accelerator: 'Shift+Cmd+W' }] : [{ role: 'minimize' }, { role: 'close', accelerator: 'Shift+Ctrl+W' }],
    },
    {
      role: 'help',
      submenu: [{ label: 'Keyboard Shortcuts', click: () => sendMenu('shortcuts') }],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// --- watching the vault ----------------------------------------------------
// Notes changed by another app (Obsidian, iCloud, git, Finder) show up right
// away instead of on the next window focus. macOS reports changes for the
// whole tree through one recursive fs.watch (FSEvents).

const OWN_WRITE_MS = 1500;
const ownWrites = new Map(); // absolute path -> time Mufka last wrote it
function noteOwnWrite(file) {
  const now = Date.now();
  for (const [p, t] of ownWrites) if (now - t > OWN_WRITE_MS) ownWrites.delete(p);
  ownWrites.set(path.resolve(file), now);
}

let watcher = null;
let changeTimer = null;
function watchVault() {
  if (watcher) { watcher.close(); watcher = null; }
  const root = notesRoot();
  if (!isDir(root)) return;
  try {
    watcher = fs.watch(root, { recursive: true }, (_type, filename) => {
      if (!isExternalChange(root, filename ? String(filename) : '', ownWrites, Date.now(), OWN_WRITE_MS)) return;
      // Coalesce bursts (a git checkout, a sync) into one refresh.
      clearTimeout(changeTimer);
      changeTimer = setTimeout(() => {
        for (const w of BrowserWindow.getAllWindows()) w.webContents.send('notes:changed');
      }, 250);
    });
    watcher.on('error', () => { watcher?.close(); watcher = null; });
  } catch {
    watcher = null; // e.g. the folder vanished; focus refresh still works
  }
}

// --- switching the vault --------------------------------------------------

// Remember the folder (null = back to the default), rebuild the menu and reload
// every window so all views start clean against the new vault.
function setVault(folder, bookmark) {
  writeSettings({ vaultPath: folder || undefined, vaultBookmark: (folder && bookmark) || undefined });
  loadVault();
  watchVault();
  buildMenu();
  for (const w of BrowserWindow.getAllWindows()) w.reload();
}

async function chooseVault() {
  const win = BrowserWindow.getFocusedWindow() || BrowserWindow.getAllWindows()[0];
  const res = await dialog.showOpenDialog(win, {
    title: 'Open Notes Folder',
    message: 'The folder your notes live in (e.g. an Obsidian vault). Its .md files become your notes.',
    defaultPath: dialogPath(),
    properties: ['openDirectory', 'createDirectory'],
    securityScopedBookmarks: Boolean(process.mas),
  });
  if (res.canceled || !res.filePaths.length) return;
  const folder = res.filePaths[0];
  const error = vaultChoiceError(folder, { home: realHome(), userData: app.getPath('userData') });
  if (error) {
    await dialog.showMessageBox(win, { type: 'warning', message: error, detail: folder });
    return;
  }
  setVault(folder, res.bookmarks && res.bookmarks[0]);
}

// The Mac store build starts with its notes inside its own container, out of
// sight in Finder; on the first start it asks once where they should live.
// The Windows one keeps them in Documents/Mufka like the Releases build.
async function askNotesFolderOnce(win) {
  const s = readSettings();
  if (!STORE || process.windowsStore || s.notesFolderAsked || typeof s.vaultPath === 'string') return;
  const { response } = await dialog.showMessageBox(win, {
    type: 'question',
    message: 'Where should your notes live?',
    detail: 'Mufka keeps every note as a Markdown file. Choose a folder you can see in Finder, such as one in Documents, or an Obsidian vault. You can change it later in Settings → General.',
    buttons: ['Choose Folder…', 'Keep Them in Mufka'],
    defaultId: 0,
    cancelId: 1,
  });
  // Recorded once answered, so a start that never got that far asks again.
  writeSettings({ notesFolderAsked: true });
  if (response === 0) await chooseVault();
}

// A saved vault that is gone (unplugged drive, renamed folder) falls back to the
// default for this session; the setting is kept so it comes back with the drive.
function warnIfVaultMissing(win) {
  if (!vault.missing) return;
  dialog.showMessageBox(win, {
    type: 'warning',
    message: 'Notes folder not found',
    detail: `${vault.missing}\n\nUsing the default notes folder. Restart Mufka when the folder is back, or choose another one with File > Open Notes Folder….`,
  });
}

// --- Quick note (⌃⌥N, lib/quicknote.mjs) -----------------------------------
// A small box over whatever app is in front: one line goes to today's daily
// note, or "Name: text" to that note. It is the app's own page (index.html#quick,
// src/quick.js) in a window that closes when it loses focus.
const QUICK_KEY = 'Control+Alt+N';
let quickWin = null;
const mainWindow = () => BrowserWindow.getAllWindows().find((w) => w !== quickWin && !w.isDestroyed()) || null;
function openQuick() {
  if (quickWin && !quickWin.isDestroyed()) { quickWin.show(); quickWin.focus(); return; }
  const { workArea } = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  const width = 640; const height = 92;
  const win = new BrowserWindow({
    width, height,
    x: Math.round(workArea.x + (workArea.width - width) / 2),
    y: Math.round(workArea.y + workArea.height * 0.22),
    frame: false, resizable: false, minimizable: false, maximizable: false, fullscreenable: false,
    alwaysOnTop: true, skipTaskbar: true, show: false, title: 'Quick note',
    // macOS: a panel takes the keyboard without bringing Mufka's other windows forward.
    ...(process.platform === 'darwin' ? { type: 'panel' } : {}),
    backgroundColor: chrome().bg,
    webPreferences: { preload: path.join(__dirname, '../preload/index.js'), contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  quickWin = win;
  const id = win.webContents.id;
  appRenderers.add(id);
  win.webContents.once('destroyed', () => appRenderers.delete(id));
  win.on('blur', () => closeQuick());
  win.once('ready-to-show', () => { win.show(); win.focus(); });
  const devUrl = process.env.ELECTRON_RENDERER_URL;
  if (!app.isPackaged && devUrl) win.loadURL(`${devUrl}/index.html#quick`);
  else win.loadFile(path.join(__dirname, '../renderer/index.html'), { hash: 'quick' });
}
function closeQuick() {
  const win = quickWin; quickWin = null;
  if (!win || win.isDestroyed()) return;
  win.destroy();
}
const quickRels = () => walkVault().notes.map((n) => n.rel);
function quickAdd(text) {
  const t = quickTarget(text, quickRels());
  if (!t.body) return { ok: false };
  if (t.rel) {
    const cur = readNoteRel(t.rel);
    writeNoteRel(t.rel, appendLine(cur ? cur.content : '', t.body));
  } else {
    const key = dayKey(new Date());
    const cur = readDaily(key);
    writeDaily(key, appendLine(cur ? cur.content : '', dailyLine(t.body)));
  }
  for (const w of BrowserWindow.getAllWindows()) if (w !== quickWin) w.webContents.send('notes:changed');
  return { ok: true, to: t.title || null };
}

function createWindow() {
  const win = new BrowserWindow({
    width: 1200,
    height: 780,
    minWidth: 640,
    minHeight: 480,
    title: 'Mufka',
    // Like Obsidian: no system title bar; the traffic lights sit in Mufka's own
    // top bar, which drags the window (src/styles.css, "Title bar").
    ...(process.platform === 'darwin'
      ? { titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 16, y: 15 } }
      // Windows: the same bar, with the system's minimise/maximise/close on its right.
      : { titleBarStyle: 'hidden', titleBarOverlay: { color: chrome().bg, symbolColor: chrome().fg, height: 44 } }),
    backgroundColor: chrome().bg,
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  const rendererId = win.webContents.id;
  appRenderers.add(rendererId);
  win.webContents.once('destroyed', () => appRenderers.delete(rendererId));
  loadPage(win, 'index.html');
  // Re-read notes when the window regains focus, so edits made in another app
  // (or Finder) show up.
  win.on('focus', () => win.webContents.send('notes:changed'));
  // Full screen hides the traffic lights, so the bar no longer leaves room for them.
  win.on('enter-full-screen', () => win.webContents.send('window:fullscreen', true));
  win.on('leave-full-screen', () => win.webContents.send('window:fullscreen', false));
  return win;
}

// Synchronous so the renderer can gate dev-only hooks at module load.
const { trustedSender, assertTrustedSender, wrap } = createSenderCheck({
  appRenderers,
  isPackaged: () => app.isPackaged,
  devUrl: () => process.env.ELECTRON_RENDERER_URL,
  rendererFile: path.join(__dirname, '../renderer/index.html'),
});

ipcMain.on('mufka:isPackaged', (event) => { event.returnValue = trustedSender(event) && app.isPackaged; });
ipcMain.on('mufka:isStore', (event) => { event.returnValue = trustedSender(event) && STORE; });

ipcMain.handle('planner:load', (event) => { assertTrustedSender(event); return readStore(); });

ipcMain.handle('planner:save', (_event, data) => {
  assertTrustedSender(_event);
  writeStore(data);
  return { ok: true };
});

// Show a native notification for a plan whose time has arrived. The renderer
// decides what is due (shared lib) and asks main to display it.
ipcMain.handle('planner:notify', (event, payload) => {
  assertTrustedSender(event);
  const title = typeof payload?.title === 'string' ? payload.title : 'Mufka';
  const body = typeof payload?.body === 'string' ? payload.body : '';
  // When the system notification cannot be shown, the window shows the
  // reminder itself instead of losing it.
  const fallback = () => { if (!event.sender.isDestroyed()) event.sender.send('planner:notifyFailed', { title, body }); };
  if (!Notification.isSupported()) { fallback(); return { ok: false }; }
  const n = new Notification({ title, body });
  n.on('click', () => {
    const win = BrowserWindow.getAllWindows()[0];
    if (win) { win.show(); win.focus(); }
  });
  // Since Electron 42 macOS notifications use UNNotification, which requires a
  // code-signed app; unsigned builds get 'failed' instead of a notification.
  n.on('failed', (_e, error) => { console.warn(`Notification failed: ${error}`); fallback(); });
  n.show();
  return { ok: true };
});

// Export the current store to a user-chosen JSON file.
ipcMain.handle('planner:export', async (_event, data) => {
  assertTrustedSender(_event);
  const name = `mufka-backup-${dayKey(new Date())}.json`;
  const res = await dialog.showSaveDialog({
    title: 'Export Plans',
    defaultPath: dialogPath(name),
    filters: [{ name: 'JSON', extensions: ['json'] }],
  });
  if (res.canceled || !res.filePath) return { canceled: true };
  rememberDialogDir(res.filePath);
  fs.writeFileSync(res.filePath, JSON.stringify(data, null, 2), 'utf8');
  return { ok: true, path: res.filePath };
});

// Read a user-chosen JSON file and hand its contents to the renderer, which
// migrates and merges. Main never touches the real store during import.
ipcMain.handle('planner:import', async (event) => {
  assertTrustedSender(event);
  const res = await dialog.showOpenDialog({
    title: 'Import Plans',
    defaultPath: dialogPath(),
    properties: ['openFile'],
    filters: [{ name: 'JSON', extensions: ['json'] }],
  });
  if (res.canceled || !res.filePaths.length) return { canceled: true };
  rememberDialogDir(res.filePaths[0]);
  try {
    const text = fs.readFileSync(res.filePaths[0], 'utf8');
    return { data: JSON.parse(text) };
  } catch (err) {
    return { error: err.message };
  }
});

// Notes IPC. Each handler wraps a helper (wrap, lib/ipc-guard.mjs) and reports errors as { error }.
ipcMain.handle('notes:tree', wrap(() => walkVault()));
ipcMain.handle('notes:all', wrap(() => collectNotes()));
ipcMain.handle('notes:sync', wrap((since) => syncVault(Number.isFinite(since) ? since : -1)));
ipcMain.handle('dataview:runJs', wrap((payload) => runDataviewJs(payload)));
ipcMain.handle('mermaid:render', wrap((code) => renderMermaid(code)));
ipcMain.handle('theme:get', wrap(() => themeChoice()));
ipcMain.handle('theme:set', wrap((choice) => {
  if (!THEMES.includes(choice)) throw new Error('Unknown theme');
  writeSettings({ theme: choice === 'system' ? undefined : choice });
  nativeTheme.themeSource = choice;
  return choice;
}));
ipcMain.handle('notes:read', wrap((rel) => readNoteRel(rel)));
ipcMain.handle('notes:write', wrap((rel, content, base) => writeNoteRel(rel, content, base)));
ipcMain.handle('notes:create', wrap((parentRel, name) => createNote(parentRel, name)));
ipcMain.handle('notes:createFolder', wrap((parentRel, name) => createFolder(parentRel, name)));
ipcMain.handle('notes:rename', wrap((rel, newName) => renameNoteRel(rel, newName)));
ipcMain.handle('notes:renameFolder', wrap((rel, newName) => renameFolder(rel, newName)));
ipcMain.handle('notes:move', wrap((srcRel, destFolderRel) => moveEntry(srcRel, destFolderRel)));
ipcMain.handle('notes:delete', wrap((rel) => trashNote(rel)));
ipcMain.handle('notes:deleteFolder', wrap((rel) => trashFolder(rel)));
ipcMain.handle('notes:dailyDates', wrap(() => {
  if (!isDir(dailyRoot())) return [];
  return fs.readdirSync(dailyRoot())
    .filter((n) => /^\d{4}-\d{2}-\d{2}\.md$/.test(n))
    .map((n) => n.replace(/\.md$/, ''));
}));
ipcMain.handle('notes:readDaily', wrap((dateKey) => readDaily(dateKey)));
ipcMain.handle('notes:writeDaily', wrap((dateKey, content, base) => writeDaily(dateKey, content, base)));
ipcMain.handle('notes:deleteDaily', wrap((dateKey) => deleteDaily(dateKey)));
ipcMain.handle('history:list', wrap((rel) => historyList(rel)));
ipcMain.handle('history:get', wrap((rel, t) => historyGet(rel, t)));
ipcMain.handle('history:restore', wrap((rel, t) => historyRestore(rel, t)));
ipcMain.handle('history:deleted', wrap(() => historyDeleted()));
ipcMain.handle('history:restoreDeleted', wrap((rel, t) => historyRestoreDeleted(rel, t)));
ipcMain.handle('vault:info', wrap(() => ({ name: path.basename(notesRoot()), path: notesRoot(), custom: vault.custom })));
ipcMain.handle('update:get', wrap(() => updateInfo()));
ipcMain.handle('update:set', wrap((patch) => {
  if (patch && typeof patch.auto === 'boolean') writeSettings({ autoUpdate: patch.auto ? undefined : false });
  if (patch && patch.auto) checkForUpdates();
  return updateInfo();
}));
ipcMain.handle('voice:status', wrap(async () => ({
  handy: { installed: Boolean(handyPath()) },
  studio: { running: await studioRunning(), installed: Boolean(studioApp()) },
})));
ipcMain.handle('voice:openStudio', wrap(async () => { const a = studioApp(); if (!a) throw new Error('VoiceStudio is not installed'); await shell.openPath(a); return { ok: true }; }));
ipcMain.handle('voice:handyToggle', wrap(() => handyToggle()));
ipcMain.handle('voice:transcribe', wrap((wav) => handyTranscribe(wav)));
ipcMain.handle('voice:studioTranscribe', wrap((data, name) => studioTranscribe(data, name)));
ipcMain.handle('voice:cancel', wrap(() => { if (handyJob) handyJob.kill(); if (studioJob) studioJob.abort(); return { ok: true }; }));
ipcMain.handle('voice:saveAudio', wrap((noteDir, name, data) => saveAudio(noteDir, name, data)));
// The microphone, for "Record now": macOS asks the person once.
ipcMain.handle('quick:target', wrap((text) => { const t = quickTarget(String(text || ''), quickRels()); return { to: t.title || null }; }));
ipcMain.handle('quick:add', wrap((text) => quickAdd(String(text || ''))));
ipcMain.handle('quick:close', wrap(() => { closeQuick(); return { ok: true }; }));
ipcMain.handle('voice:micAccess', wrap(async () => (process.platform === 'darwin' ? systemPreferences.askForMediaAccess('microphone') : true)));
ipcMain.handle('menubar:get', wrap(() => menubarOn()));
ipcMain.handle('menubar:set', wrap((on) => { writeSettings({ menubar: on ? undefined : false }); updateTray(); return menubarOn(); }));
ipcMain.handle('update:check', wrap(() => { checkForUpdates(); return updateInfo(); }));
ipcMain.handle('update:install', wrap(() => {
  if (updater && updateState.state === 'ready') setImmediate(() => updater.quitAndInstall());
  return { ok: true };
}));
ipcMain.handle('mcp:get', wrap(() => mcpInfo()));
ipcMain.handle('mcp:set', wrap((patch) => {
  const next = { ...mcpSettings() };
  for (const k of ['enabled', 'allowWrite', 'allowTicks']) if (patch && typeof patch[k] === 'boolean') next[k] = patch[k];
  writeSettings({ mcp: next });
  return mcpInfo();
}));
ipcMain.handle('vault:choose', wrap(async () => { await chooseVault(); return { ok: true }; }));
ipcMain.handle('vault:useDefault', wrap(() => { setVault(null); return { ok: true }; }));
ipcMain.handle('notes:reveal', wrap(() => { ensureNotesDirs(); shell.showItemInFolder(notesRoot()); return { ok: true }; }));
// A note or folder of the vault shown in Finder / Explorer (its path checked).
ipcMain.handle('notes:revealItem', wrap((rel) => { shell.showItemInFolder(safeAbs(rel)); return { ok: true }; }));
ipcMain.handle('attach:list', wrap(() => vaultFiles()));
ipcMain.handle('attach:paste', wrap((noteDir) => attachPaste(noteDir)));
ipcMain.handle('attach:pick', wrap((noteDir) => attachPick(noteDir)));
ipcMain.handle('attach:addFiles', wrap((paths, noteDir) => attachAddFiles(paths, noteDir)));
ipcMain.handle('attach:readImage', wrap((rel) => attachReadImage(rel)));
ipcMain.handle('attach:writeImage', wrap((noteDir, name, dataURL) => attachWriteImage(noteDir, name, dataURL)));
ipcMain.handle('notes:layout', wrap(() => layout()));
ipcMain.handle('bookmarks:list', wrap(() => bm.bookmarkedPaths(bookmarksRead())));
ipcMain.handle('treestyle:read', wrap(() => treeStyleRead()));
ipcMain.handle('treestyle:write', wrap((data) => treeStyleWrite(data)));
ipcMain.handle('bookmarks:toggle', wrap((rel) => bookmarksToggle(rel)));
ipcMain.handle('attach:open', wrap((rel) => attachOpen(rel)));
ipcMain.handle('attach:unused', wrap(() => attachUnused()));
ipcMain.handle('attach:trash', wrap((names) => attachTrash(names)));
ipcMain.handle('app:clipboardText', wrap(async () => clipboard.readText()));
ipcMain.handle('app:copy', wrap(async (text) => { await clipboard.writeText(String(text ?? '')); return { ok: true }; }));
ipcMain.handle('notes:exportMarkdown', wrap((title, content) => exportMarkdown(title, content)));
ipcMain.handle('notes:exportPDF', wrap((title, src, noteDir, html) => exportPDF(title, src, noteDir, html)));
ipcMain.handle('wispr:status', wrap(() => wisprStatus()));
ipcMain.handle('wispr:connect', wrap(() => wisprConnect()));
ipcMain.handle('wispr:cancel', wrap(() => { if (wisprSignIn) wisprSignIn.cancel(); return { ok: true }; }));
ipcMain.handle('wispr:disconnect', wrap(() => wisprDisconnect()));
ipcMain.handle('wispr:refresh', wrap(async () => ({ account: await wisprAccount() })));
ipcMain.handle('wispr:sync', wrap(() => wisprSync()));
ipcMain.handle('calendar:status', wrap(() => calendarStatus()));
ipcMain.handle('calendar:connect', wrap((id) => calConnect(String(id))));
ipcMain.handle('calendar:cancel', wrap((id) => { const s = calSignIns[String(id)]; if (s) s.cancel(); return { ok: true }; }));
ipcMain.handle('calendar:disconnect', wrap((id) => calDisconnect(String(id))));
ipcMain.handle('calendar:refresh', wrap(() => calRefresh()));
ipcMain.handle('calendar:setShown', wrap((id, calId, shown) => setCalendarShown(String(id), String(calId), Boolean(shown))));
ipcMain.handle('calendar:events', wrap((from, to) => calendarEvents(String(from), String(to))));
// Web clipper: the page's HTML, fetched here (the renderer's CSP allows no
// network). http(s) only, text/html only, at most 5 MB, 20 seconds.
ipcMain.handle('clip:fetch', wrap(async (url) => {
  let u;
  try { u = new URL(String(url)); } catch { return { error: 'That is not a web address' }; }
  if (!/^https?:$/.test(u.protocol)) return { error: 'Only http and https pages can be clipped' };
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 20000);
  try {
    const res = await fetch(u.href, { signal: ac.signal, redirect: 'follow', headers: { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130 Safari/537.36', Accept: 'text/html,application/xhtml+xml' } });
    if (!res.ok) return { error: `The page answered ${res.status}` };
    const type = res.headers.get('content-type') || '';
    if (!/html|xml/i.test(type)) return { error: 'That address is not a web page' };
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > 5 * 1024 * 1024) return { error: 'The page is too large' };
    const charset = (/charset=([\w-]+)/i.exec(type) || [])[1] || 'utf-8';
    let html;
    try { html = new TextDecoder(charset).decode(buf); } catch { html = buf.toString('utf8'); }
    return { html, url: res.url || u.href };
  } catch (e) {
    return { error: e.name === 'AbortError' ? 'The page took too long' : 'Could not reach the page' };
  } finally { clearTimeout(timer); }
}));

ipcMain.handle('notes:openExternal', wrap((url) => {
  if (!/^https?:\/\//i.test(String(url))) return { error: 'blocked' };
  shell.openExternal(url);
  return { ok: true };
}));

// Security: no page of the app may navigate away from what main loaded (e.g. a
// file dropped outside a drop zone, or a link that escaped the renderer's click
// handling), open new windows, or attach webviews. Navigating would load a page
// that still gets the preload bridge. http(s) window.open targets go to the
// default browser instead, like every other external link.
app.on('web-contents-created', (_event, contents) => {
  contents.on('will-navigate', (event) => event.preventDefault());
  contents.on('will-attach-webview', (event) => event.preventDefault());
  contents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
});

app.on('will-quit', () => { saveVaultCache(); globalShortcut.unregisterAll(); });

app.whenReady().then(() => {
  // Light, dark or the system's (Settings → Appearance).
  nativeTheme.themeSource = themeChoice();
  nativeTheme.on('updated', applyChrome);
  // Expired note versions go a little after start-up (file recovery).
  setTimeout(() => { try { history().prune(); } catch { /* best effort */ } }, 15000);
  // Windows shows notifications only for an app with an id (the installer's).
  if (process.platform === 'win32') app.setAppUserModelId('com.mufka.app');
  // Unpackaged runs use node_modules' Electron.app, whose bundle icon is
  // Electron's; show the Mufka icon in the Dock instead. Packaged builds get it
  // from the bundle (build/icon.icns).
  if (!app.isPackaged && process.platform === 'darwin') {
    const icon = path.join(app.getAppPath(), 'build/icon.png');
    if (fs.existsSync(icon)) app.dock.setIcon(icon);
  }
  moveNotesToDocuments();
  loadVault();
  ensureNotesDirs();
  watchVault();
  registerAttachProtocol();
  registerFontProtocol();
  buildMenu();
  wisprSchedule();
  initUpdates();
  startTray();
  const win = createWindow();
  win.webContents.once('did-finish-load', () => { warnIfVaultMissing(win); askNotesFolderOnce(win); });
  app.on('activate', () => {
    if (!mainWindow()) createWindow();
  });
  globalShortcut.register(QUICK_KEY, openQuick);
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

