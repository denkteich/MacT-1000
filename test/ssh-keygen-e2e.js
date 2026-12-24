'use strict';
/* E2E: Generator für SSH-Schlüsselpaare (ab 1.9.25)
 * Menü, Vorschlag, Fehlermeldungen, Erzeugen mit Passphrase, Kopieren, Übernahme in den Session-Editor
 * Aufruf: electron test/ssh-keygen-e2e.js   (MACT_SHOTS=Ordner für Bildschirmfotos, MACT_KEYGEN_EN=1 für Englisch) */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { app, clipboard, dialog, Menu } = require('electron');
const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'mact-keygen-e2e-'));
os.homedir = () => ud; // Schlüssel nur im Testordner anlegen, nie im echten ~/.ssh
app.setPath('userData', ud);
app.setPath('home', ud);
let copied = '';
clipboard.writeText = (t) => { copied = t; }; // echte Zwischenablage nicht anfassen
process.env.MACT_UPDATE_DELAY = '600000';
const shots = process.env.MACT_SHOTS || '';
const EN = process.env.MACT_KEYGEN_EN === '1';
fs.writeFileSync(path.join(ud, 'settings.json'), JSON.stringify({ language: EN ? 'en' : 'de' }));
const noop = () => {};
const pty = require.resolve('node-pty');
require.cache[pty] = { id: pty, filename: pty, loaded: true, exports: { spawn: () => ({ onData: noop, onExit: noop, resize: noop, write: noop, kill: noop }) } };
const { utils } = require('ssh2');

app.on('browser-window-created', (_event, win) => {
  win.webContents.once('did-finish-load', async () => {
    const js = code => win.webContents.executeJavaScript(code);
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    const wait = async (code) => { for (let i = 0; i < 200; i++) { if (await js(`!!(${code})`)) return; await sleep(75); } throw new Error('timeout: ' + code); };
    const shot = async (name) => { if (!shots) return; await sleep(300); fs.writeFileSync(path.join(shots, name + '.png'), (await win.webContents.capturePage()).toPNG()); };
    const top = '#modal-root > .modal-backdrop:last-child';
    const btn = (label) => js(`(() => { const b = [...document.querySelectorAll('${top} .btn')].find(b => b.textContent === ${JSON.stringify(label)}); if (!b) throw new Error('Knopf fehlt: ' + ${JSON.stringify(label)}); b.click(); })()`);
    const set = (name, v, ev = 'input') => js(`(() => { const i = document.querySelector('${top} [name=${name}]'); i.value = ${JSON.stringify(v)}; i.dispatchEvent(new Event('${ev}', { bubbles: true })); })()`);
    const val = (name) => js(`document.querySelector('${top} [name=${name}]').value`);
    const err = (rx) => wait(`${rx}.test(document.querySelector('.keygen-err').textContent)`);
    const open = async () => { await js(`runCommand('sshKeygen')`); await wait(`document.querySelector('.keygen')`); };
    const text = () => js(`document.querySelector('${top}').innerText + [...document.querySelectorAll('${top} [placeholder]')].map(e => e.placeholder).join(' ')`);
    try {
      await wait(`typeof S !== 'undefined' && S.tabs.length > 0`);
      if (EN) {
        const german = /[äöüß„]|Schl[uü]ssel|Speicher|Passphrase kann|Wiederholen|Abbrechen|empfohlen/;
        await open(); await shot('keygen-en'); assert.doesNotMatch(await text(), german);
        await btn('Generate'); await wait(`document.querySelector('.keygen-result')`);
        await shot('keygen-en-result'); assert.doesNotMatch(await text(), german);
        console.log('ssh-keygen-e2e (en): OK'); app.exit(0); return;
      }
      assert.ok(Menu.getApplicationMenu().items.some(m => m.submenu && m.submenu.items.some(i => i.label === 'SSH-Schlüsselpaar erzeugen…')), 'Menüpunkt');

      // 1) Vorschlag folgt dem Typ, bis der Name von Hand geändert wird
      await open();
      assert.equal(await val('keyFile'), '~/.ssh/id_ed25519');
      await set('keyType', 'rsa-4096', 'change'); await wait(`document.querySelector('[name=keyFile]').value === '~/.ssh/id_rsa'`);
      await set('keyType', 'ed25519', 'change'); await wait(`document.querySelector('[name=keyFile]').value === '~/.ssh/id_ed25519'`);
      await set('keyComment', 'harald@mac');
      await shot('keygen-1');

      // 2) Fehler bleiben im Dialog und legen nichts an
      await set('keyPass', 'geheim123'); await btn('Erzeugen'); await err('/stimmen nicht/');
      await set('keyPass', '123'); await set('keyPass2', '123'); await btn('Erzeugen'); await err('/mindestens 5/');
      assert.ok(!fs.existsSync(path.join(ud, '.ssh')));

      // 3) mit Passphrase erzeugen, öffentlichen Schlüssel kopieren
      await set('keyPass', 'geheim123'); await set('keyPass2', 'geheim123'); await btn('Erzeugen');
      await wait(`document.querySelector('.keygen-result')`);
      assert.equal(await js(`!!document.querySelector('.keygen')`), false);
      const file = path.join(ud, '.ssh', 'id_ed25519');
      const pubLine = fs.readFileSync(file + '.pub', 'utf8').trim();
      assert.equal(await val('keyPublic'), pubLine);
      assert.match(pubLine, /^ssh-ed25519 \S+ harald@mac$/);
      const priv = utils.parseKey(fs.readFileSync(file), 'geheim123');
      assert.ok(!(priv instanceof Error), String(priv));
      assert.equal(utils.parseKey(pubLine).verify(Buffer.from('x'), priv.sign(Buffer.from('x'))), true);
      await shot('keygen-2');
      await btn('Öffentlichen Schlüssel kopieren'); await sleep(200);
      assert.equal(copied, pubLine);
      await btn('Schließen'); await wait(`!document.querySelector('.modal')`);

      // 4) aus dem Session-Editor: nächster freier Name, Pfad wird eingetragen, übrige Eingaben bleiben
      await js(`runCommand('newSession')`); await wait(`document.querySelector('.modal [name=identityFile]')`);
      await set('host', 'server1');
      await btn('Erzeugen…'); await wait(`document.querySelector('.keygen')`);
      assert.equal(await val('keyFile'), '~/.ssh/id_ed25519_2');
      await set('keyFile', '~/.ssh/id_ed25519'); await btn('Erzeugen'); await err('/bereits/');
      dialog.showSaveDialog = async () => ({ canceled: false, filePath: path.join(ud, 'mein schlüssel') });
      await btn('…'); await wait(`document.querySelector('[name=keyFile]').value.endsWith('mein schlüssel')`);
      await set('keyType', 'rsa-2048', 'change'); await sleep(200);
      assert.equal(await val('keyFile'), path.join(ud, 'mein schlüssel'), 'gewählter Name bleibt beim Typwechsel');
      await btn('Erzeugen'); await wait(`document.querySelector('.keygen-result')`);
      await btn('Schließen'); await wait(`document.querySelectorAll('.modal').length === 1`);
      assert.equal(await val('identityFile'), path.join(ud, 'mein schlüssel'));
      assert.equal(await val('host'), 'server1');
      assert.ok(!(utils.parseKey(fs.readFileSync(path.join(ud, 'mein schlüssel'))) instanceof Error));
      await shot('keygen-3-session');
      // 5) alle Typen auch mit der Kryptobibliothek von Electron
      for (const type of Object.keys(require('../src/ssh-keygen').TYPES)) {
        const k = await require('../src/ssh-keygen').generateKeyPair({ type, passphrase: 'geheim123' });
        assert.equal(utils.parseKey(k.publicKey).verify(Buffer.from('x'), utils.parseKey(k.privateKey, 'geheim123').sign(Buffer.from('x'))), true, type);
      }
      console.log('ssh-keygen-e2e: OK');
      app.exit(0);
    } catch (e) { console.error(e); await shot('keygen-fehler'); app.exit(1); }
  });
});
require('../src/main.js');
