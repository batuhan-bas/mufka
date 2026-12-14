// End-to-end check of what the Mac App Store build does differently, run as a
// normal build with MUFKA_STORE=1 (the sandbox itself exists only in a signed
// MAS build): the first start asks where the notes live and the chosen folder
// becomes the vault; Settings has no Updates, no AI clients and no Handy.
// Run: npm run build && npm run e2e:store
const { app, BrowserWindow, dialog } = require('electron');
const path = require('path'); const fs = require('fs'); const os = require('os');

process.env.MUFKA_STORE = '1';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mufka-e2e-store-'));
app.setPath('userData', tmp);
app.setPath('documents', path.join(tmp, 'Documents'));
setTimeout(() => { console.log('[E2E-STORE] FAIL: timed out'); app.exit(1); }, 90 * 1000).unref();
process.chdir(path.join(__dirname, '..'));

const chosen = path.join(tmp, 'Picked');
fs.mkdirSync(chosen);
fs.writeFileSync(path.join(chosen, 'Hello store.md'), '# Hello store\n');
const asked = [];
const opts = (args) => (args.length > 1 ? args[1] : args[0]);
dialog.showMessageBox = async (...args) => { asked.push(opts(args).message); return { response: 0 }; };
dialog.showOpenDialog = async (...args) => { asked.push(`open: ${opts(args).title}`); return { canceled: false, filePaths: [chosen] }; };

app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
require('../out/main/index.js');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const settings = () => { try { return JSON.parse(fs.readFileSync(path.join(tmp, 'settings.json'), 'utf8')); } catch { return {}; } };
function assert(cond, msg) { if (!cond) throw new Error(msg); }
async function until(fn, ms = 8000) {
  const t = Date.now();
  while (Date.now() - t < ms) { try { if (await fn()) return true; } catch { /* page reloading */ } await sleep(100); }
  return false;
}

app.whenReady().then(() => setTimeout(async () => {
  try {
    const wc = () => BrowserWindow.getAllWindows()[0].webContents;
    const js = (code) => wc().executeJavaScript(code);

    assert(await until(() => settings().vaultPath === chosen), `the chosen folder did not become the vault: ${JSON.stringify(settings())}`);
    assert(asked[0] === 'Where should your notes live?' && /^open: /.test(asked[1]), `first start did not ask: ${JSON.stringify(asked)}`);
    assert(settings().notesFolderAsked === true, 'the question was not recorded');
    assert(await until(() => js('document.body.textContent.includes("Hello store")')), 'notes of the chosen folder are not shown');
    assert(await js('window.notes.isStore === true'), 'the page does not know it is the store build');

    await js('document.querySelector("#settings-btn").click()');
    assert(await until(() => js('!!document.querySelector(".settings-nav-item")')), 'Settings did not open');
    const pages = await js('[...document.querySelectorAll(".settings-nav-item")].map((b) => b.dataset.page)');
    assert(!pages.includes('ai') && pages.includes('general'), `AI clients page shown: ${pages}`);
    assert(await js('!document.querySelector("[data-update]") && !!document.querySelector(".vault-row")'), 'Updates shown on General');
    assert(await js('!document.querySelector(".conn-row[data-conn=handy]") && !!document.querySelector(".conn-row[data-conn=wispr]")'), 'Handy shown on Voice');

    console.log('[E2E-STORE] OK');
    app.exit(0);
  } catch (err) {
    console.log(`[E2E-STORE] FAIL: ${err.message}`);
    app.exit(1);
  }
}, 1500));
