'use strict';
/* E2E: Windows-Setup-Update in der Oberfläche – neue Version wird im Hintergrund geladen, geprüft und zur Installation angeboten.
 * Läuft auch auf dem Mac (MACT_UPDATER=win, lokaler Release-Server, Installationsordner = Temp). Installiert wird nichts. */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { app } = require('electron');
const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'mact-updwin-e2e-'));
app.setPath('userData', ud);
const shots = process.env.MACT_SHOTS || '';
const noop = () => {};
const pty = require.resolve('node-pty');
require.cache[pty] = { id: pty, filename: pty, loaded: true, exports: { spawn: () => ({ onData: noop, onExit: noop, resize: noop, write: noop, kill: noop }) } };

const exe = Buffer.concat([Buffer.from('MZ'), crypto.randomBytes(300000)]);
const sha = crypto.createHash('sha256').update(exe).digest('hex');
const srv = http.createServer((req, res) => {
  const base = `http://127.0.0.1:${srv.address().port}`;
  if (req.url === '/api') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ tag_name: 'v99.0.0', html_url: base + '/rel', name: 'MacT-1000 99.0.0', body: 'Test', published_at: new Date().toISOString(),
      assets: [{ name: 'MacT-1000-99.0.0-setup.exe', size: exe.length, digest: 'sha256:' + sha, browser_download_url: base + '/setup.exe' },
        { name: 'MacT-1000-99.0.0-portable.exe', size: 5, browser_download_url: base + '/portable.exe' }] }));
  }
  res.writeHead(200, { 'Content-Length': exe.length }); res.end(exe);
}).listen(0, '127.0.0.1', () => {
  process.env.MACT_UPDATER = 'win';
  process.env.MACT_UPDATE_API = `http://127.0.0.1:${srv.address().port}/api`;
  process.env.MACT_UPDATE_TARGET = path.join(ud, 'install');
  process.env.MACT_UPDATE_DELAY = '300';
  fs.mkdirSync(process.env.MACT_UPDATE_TARGET);
  require('../src/main');
});

app.on('browser-window-created', (_event, win) => {
  win.webContents.once('did-finish-load', async () => {
    const js = code => win.webContents.executeJavaScript(code);
    const wait = async (code, n = 150) => { for (let i = 0; i < n; i++) { if (await js(`!!(${code})`)) return; await new Promise(r => setTimeout(r, 100)); } throw new Error('timeout: ' + code); };
    const shot = async (name) => { if (!shots) return; await new Promise(r => setTimeout(r, 250)); const img = await win.webContents.capturePage(); fs.writeFileSync(path.join(shots, name + '.png'), img.toPNG()); };
    try {
      await wait(`typeof S !== 'undefined' && S.tabs.length > 0`);
      // Hinweis erscheint, „Jetzt aktualisieren“ (nicht „Herunterladen“ im Browser)
      await wait(`!document.querySelector('#update-banner').hidden`);
      const st0 = await js(`api.update.dlStatus()`);
      assert.equal(st0.kind, 'setup'); assert.equal(st0.canInstall, true); assert.ok(!st0.notifyOnly);
      // automatischer Download im Hintergrund → bereit, Rückfrage „Jetzt neu starten“
      // erste Frage wie unter macOS: „Jetzt installieren“ lädt das Update
      await wait(`[...document.querySelectorAll('#modal-root .modal button')].some(b => b.textContent === 'Jetzt installieren')`);
      await shot('upd-win-offer');
      await js(`[...document.querySelectorAll('#modal-root .modal button')].find(b => b.textContent === 'Jetzt installieren').click()`);
      await wait(`DL.st && DL.st.phase === 'ready'`);
      const st = await js(`DL.st`);
      assert.equal(st.digestChecked, true);
      assert.ok(fs.readFileSync(st.staged).equals(exe), 'Installer liegt geprüft bereit');
      await wait(`document.querySelector('#modal-root .upd-ask')`);
      assert.match(await js(`document.querySelector('#modal-root .modal').textContent`), /99\.0\.0 ist heruntergeladen und geprüft.*SHA-256/);
      assert.match(await js(`[...document.querySelectorAll('#modal-root .modal button')].map(b => b.textContent).join('|')`), /Jetzt neu starten/);
      await shot('upd-win-ask');
      await js(`[...document.querySelectorAll('#modal-root .modal button')].find(b => b.textContent === 'Später').click()`);
      assert.match(await js(`document.querySelector('#update-text').textContent`), /heruntergeladen und geprüft \(SHA-256 korrekt\)/);
      await shot('upd-win-banner');
      console.log('PASS updater-win e2e: setup update downloaded in background, verified, install offered');
      app.exit(0);
    } catch (e) { console.error(e); await shot('upd-win-fail'); app.exit(1); }
  });
});
