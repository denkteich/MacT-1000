'use strict';
/* E2E: alle Passwörter in der Netzwerk-Konfiguration (ab 1.9.20)
 * - Netzwerk-Konfiguration mit Team-Passphrase im Dialog aktivieren
 * - Session-Passwort, weiteres Passwort für Makros (Session-Editor) und Standard-Passwort eines Ordners landen
 *   verschlüsselt im Netzordner; die Hinweise nennen die Team-Passphrase
 * - Änderung eines anderen Rechners in der Datei kommt ohne Neustart im Fenster an */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { app, safeStorage } = require('electron');
const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'mact-sharedpw-e2e-'));
const share = fs.mkdtempSync(path.join(os.tmpdir(), 'mact-sharedpw-share-'));
app.setPath('userData', ud);
process.env.MACT_UPDATE_DELAY = '600000';
const shots = process.env.MACT_SHOTS || '';
const noop = () => {};
const pty = require.resolve('node-pty');
require.cache[pty] = { id: pty, filename: pty, loaded: true, exports: { spawn: () => ({ onData: noop, onExit: noop, resize: noop, write: noop, kill: noop }) } };
// kein Schlüsselbund im Test
const testKey = crypto.randomBytes(32);
safeStorage.isEncryptionAvailable = () => true;
safeStorage.getSelectedStorageBackend = () => 'test';
safeStorage.encryptString = (value) => { const iv = crypto.randomBytes(12); const c = crypto.createCipheriv('aes-256-gcm', testKey, iv); const b = Buffer.concat([c.update(value, 'utf8'), c.final()]); return Buffer.concat([iv, c.getAuthTag(), b]); };
safeStorage.decryptString = (data) => { const d = crypto.createDecipheriv('aes-256-gcm', testKey, data.subarray(0, 12)); d.setAuthTag(data.subarray(12, 28)); return Buffer.concat([d.update(data.subarray(28)), d.final()]).toString('utf8'); };

const { encryptSecrets, decryptSecrets } = require('../src/config-io');
const { FILE } = require('../src/shared');
const TEAM = 'Team-Passphrase-e2e';
const fileText = () => fs.readFileSync(path.join(share, FILE), 'utf8');
const secrets = () => decryptSecrets(JSON.parse(fileText()).secrets, TEAM);

app.on('browser-window-created', (_event, win) => {
  win.webContents.once('did-finish-load', async () => {
    const js = code => win.webContents.executeJavaScript(code);
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    const wait = async (code, n = 120) => { for (let i = 0; i < n; i++) { if (await js(`!!(${code})`)) return; await sleep(75); } throw new Error('timeout: ' + code); };
    const shot = async (name) => { if (!shots) return; await sleep(250); fs.writeFileSync(path.join(shots, name + '.png'), (await win.webContents.capturePage()).toPNG()); };
    const top = (sel) => `document.querySelector('#modal-root > .modal-backdrop:last-child ${sel}')`;
    const click = (label) => js(`(() => { const b = [...document.querySelectorAll('#modal-root > .modal-backdrop:last-child .modal-foot .btn')].find(b => b.textContent === ${JSON.stringify(label)}); if (!b) throw new Error('Knopf fehlt: ' + ${JSON.stringify(label)}); b.click(); })()`);
    const setField = (name, v) => js(`(() => { const i = ${top(`[name=${name}]`)}; i.value = ${JSON.stringify(v)}; i.dispatchEvent(new Event('input', { bubbles: true })); i.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    const bodyText = () => js(`${top('.modal-body')}.textContent`);
    try {
      await wait(`typeof S !== 'undefined' && S.tabs.length > 0`);
      await js(`api.master.setup('Master-Test-1')`);

      // 1) ohne Netzwerk-Konfiguration: Hinweis „nur lokal“ (Masterpasswort)
      await js(`newSessionDialog('telnet')`);
      await wait(top('[data-macro-pw]'));
      assert.match(await bodyText(), /Wird mit dem Masterpasswort verschlüsselt auf diesem Rechner gespeichert\./);
      await js(`${top('.x')}.click()`);

      // 2) Netzwerk-Konfiguration mit Team-Passphrase aktivieren
      await js(`sharedConfigDialog(); 0`);
      await wait(top('[name=dir]'));
      assert.match(await bodyText(), /Passwörter im Team teilen \(Sessions, Ordner und Makros/);
      assert.match(await bodyText(), /Standard-Passwörter der Ordner und Passwörter für Makros\) AES-256-verschlüsselt/);
      await setField('dir', share);
      await js(`(() => { const c = ${top('[name=useTeamPass]')}; c.checked = true; c.dispatchEvent(new Event('change', { bubbles: true })); })()`);
      await setField('teamPass', TEAM);
      await shot('sharedpw-1-dialog');
      await click('Aktivieren');
      await wait(`SHARED.status && SHARED.status.enabled && SHARED.status.teamSecrets && !document.querySelector('.modal')`);

      // 3) Session mit Passwort, weiterem Passwort und Ordner anlegen
      await js(`newSessionDialog('telnet')`);
      await wait(top('[data-macro-pw]'));
      assert.match(await bodyText(), /mit der Team-Passphrase in der Netzwerk-Konfiguration gespeichert/);
      assert.ok(!(await bodyText()).includes('auf diesem Rechner gespeichert'), 'Telnet-Hinweis nennt den Netzordner');
      await setField('host', '10.1.1.1'); await setField('name', 'FW Netz'); await setField('password', 'login-pw');
      await js(`(() => { ${top('[data-macro-pw-add]')}.click(); const r = [...document.querySelectorAll('#modal-root > .modal-backdrop:last-child .macro-pw-row')].pop();
        const n = r.querySelector('.mp-name'), p = r.querySelector('.mp-pw'); n.value = 'Enable'; n.dispatchEvent(new Event('input')); p.value = 'en-lokal'; p.dispatchEvent(new Event('input')); })()`);
      await shot('sharedpw-2-editor');
      await click('Speichern');
      await wait(`S.sessions.some(s => s.name === 'FW Netz')`);
      const id = await js(`S.sessions.find(s => s.name === 'FW Netz').id`);
      await js(`(async () => { const s = S.sessions.find(x => x.id === ${JSON.stringify(id)}); s.folder = 'Lab'; await persistSessions(); })()`);
      for (let i = 0; i < 40 && !(secrets()['sessionpw:' + id]); i++) await sleep(100);
      let sec = secrets();
      assert.equal(sec[id], 'login-pw', 'Session-Passwort im Netzordner');
      assert.deepEqual(sec['sessionpw:' + id], [{ name: 'Enable', password: 'en-lokal' }], 'weiteres Passwort im Netzordner');

      // 4) Standard-Passwort des Ordners im Dialog setzen
      await js(`folderPwDialog('Lab'); 0`);
      await wait(top('input[type=password]'));
      assert.match(await bodyText(), /mit der Team-Passphrase in der Netzwerk-Konfiguration gespeichert/);
      assert.ok(!(await bodyText()).includes('nicht im Netzordner'));
      await js(`(() => { const i = ${top('input[type=password]')}; i.value = 'lab-pw'; i.dispatchEvent(new Event('input')); })()`);
      await click('Speichern');
      await wait(`S.folderPw && S.folderPw.Lab === 'lab-pw' && !document.querySelector('.modal')`);
      for (let i = 0; i < 40 && secrets()['folder:Lab'] !== 'lab-pw'; i++) await sleep(100);
      assert.equal(secrets()['folder:Lab'], 'lab-pw', 'Ordner-Passwort im Netzordner');
      for (const p of ['login-pw', 'en-lokal', 'lab-pw']) assert.ok(!fileText().includes(p), 'kein Klartext: ' + p);

      // 5) anderer Rechner ändert die Passwörter in der Datei → Fenster übernimmt sie
      {
        const raw = JSON.parse(fileText());
        const s = decryptSecrets(raw.secrets, TEAM);
        s['sessionpw:' + id] = [{ name: 'Enable', password: 'en-remote' }];
        s['folder:Lab'] = 'lab-remote';
        s[id] = 'login-remote';
        raw.secrets = encryptSecrets(s, TEAM);
        raw.rev += 1; raw.updatedBy = 'anderer-rechner';
        fs.writeFileSync(path.join(share, FILE), JSON.stringify(raw, null, 2));
      }
      await wait(`S.sessionPw[${JSON.stringify(id)}] && S.sessionPw[${JSON.stringify(id)}][0].password === 'en-remote' && S.folderPw.Lab === 'lab-remote'`, 200);
      assert.equal(await js(`S.sessions.find(s => s.id === ${JSON.stringify(id)}).password`), 'login-remote');
      assert.deepEqual(await js(`sessionMacroVars(S.sessions.find(s => s.id === ${JSON.stringify(id)}))`), { Passwort: 'login-remote', Password: 'login-remote', Enable: 'en-remote' });
      await js(`editSession(S.sessions.find(s => s.id === ${JSON.stringify(id)}))`);
      await wait(top('.macro-pw-row'));
      assert.deepEqual(await js(`[...document.querySelectorAll('#modal-root > .modal-backdrop:last-child .macro-pw-row')].map(r => [r.querySelector('.mp-name').value, r.querySelector('.mp-pw').value])`), [['Enable', 'en-remote']]);
      await js(`${top('.x')}.click()`);
      // lokale Kopie nachgeführt (verschlüsselt)
      const local = fs.readFileSync(path.join(ud, 'session-passwords.json'), 'utf8');
      assert.ok(local.includes('"mp1:') && !local.includes('en-remote'));
      assert.equal(JSON.parse(fs.readFileSync(path.join(ud, 'folder-passwords.json'), 'utf8')).Lab.slice(0, 4), 'mp1:');

      console.log('PASS shared passwords: team passphrase in dialog, session/macro/folder passwords encrypted in network file, hints, remote change applied in window');
      app.exit(0);
    } catch (e) {
      console.error(e);
      await shot('sharedpw-fail');
      app.exit(1);
    }
  });
});
require('../src/main');
