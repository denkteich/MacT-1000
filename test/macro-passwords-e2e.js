'use strict';
/* E2E: Passwörter der Session als Makro-Variablen
 * - {{Passwort}} = gespeichertes Passwort der Session, weitere Passwörter im Session-Editor ({{Enable}} …)
 * - werden beim Start nicht abgefragt; bei Multi-Input bekommt jedes Pane nur die eigenen, Fehlendes wird abgefragt
 * - verschlüsselt nur lokal gespeichert, Namensprüfung, Ordner-Standard-Passwort, Duplizieren */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const path = require('node:path');
const crypto = require('node:crypto');
const { app, safeStorage, dialog } = require('electron');
const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'mact-macropw-'));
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

// Telnet-Testserver: „Password:“ → „fw>“, „enable“ → „Enable password:“ → „fw#“; protokolliert die Zeilen je Verbindung
const conns = [];
const server = net.createServer((sock) => {
  const c = { lines: [], buf: '' };
  conns.push(c);
  let stage = 'pw';
  sock.write('Password: ');
  sock.on('data', (b) => {
    c.buf += b.toString('latin1').replace(/\xff[\xfb-\xfe]./gs, '').replace(/\xff\xfa[\s\S]*?\xff\xf0/g, '');
    let i;
    while ((i = c.buf.indexOf('\r\n')) >= 0) {
      const line = c.buf.slice(0, i); c.buf = c.buf.slice(i + 2);
      c.lines.push(line);
      if (stage === 'pw') { stage = 'user'; sock.write('\r\nfw> '); }
      else if (stage === 'user' && line === 'enable') { stage = 'en'; sock.write('\r\nEnable password: '); }
      else if (stage === 'en') { stage = 'priv'; sock.write('\r\nfw# '); }
      else sock.write('\r\n' + (stage === 'priv' ? 'fw# ' : 'fw> '));
    }
  });
  sock.on('error', noop);
});

const MACRO = { id: 'mac_login', name: 'Login + Enable', steps: [
  { t: 'expect', pattern: 'Password:', regex: false, timeout: 15, onTimeout: 'abort' }, { t: 'send', text: '{{Passwort}}', enter: true },
  { t: 'expect', pattern: 'fw>', regex: false, timeout: 15, onTimeout: 'abort' }, { t: 'send', text: 'enable', enter: true },
  { t: 'expect', pattern: 'Enable password:', regex: false, timeout: 15, onTimeout: 'abort' }, { t: 'send', text: '{{Enable}}', enter: true },
  { t: 'expect', pattern: 'fw#', regex: false, timeout: 15, onTimeout: 'abort' }, { t: 'send', text: 'show run', enter: true }] };

app.on('browser-window-created', (_event, win) => {
  win.webContents.once('did-finish-load', async () => {
    const js = code => win.webContents.executeJavaScript(code);
    const wait = async (code, n = 100) => { for (let i = 0; i < n; i++) { if (await js(`!!(${code})`)) return; await new Promise(r => setTimeout(r, 75)); } throw new Error('timeout: ' + code); };
    const waitFor = async (fn, what, n = 120) => { for (let i = 0; i < n; i++) { if (fn()) return; await new Promise(r => setTimeout(r, 75)); } throw new Error('timeout: ' + what + ' ' + JSON.stringify(conns.map(c => c.lines))); };
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    const shot = async (name) => { if (!shots) return; await sleep(250); fs.writeFileSync(path.join(shots, name + '.png'), (await win.webContents.capturePage()).toPNG()); };
    const top = (sel) => `document.querySelector('#modal-root > .modal-backdrop:last-child ${sel}')`;
    const click = (label) => js(`(() => { const b = [...document.querySelectorAll('#modal-root > .modal-backdrop:last-child .modal-foot .btn')].find(b => b.textContent === ${JSON.stringify(label)}); if (!b) throw new Error('Knopf fehlt: ' + ${JSON.stringify(label)}); b.click(); })()`);
    const setField = (name, v) => js(`(() => { const i = ${top(`[name=${name}]`)}; i.value = ${JSON.stringify(v)}; i.dispatchEvent(new Event('input', { bubbles: true })); i.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    const addPw = (name, pw) => js(`(() => { ${top('[data-macro-pw-add]')}.click(); const r = [...document.querySelectorAll('#modal-root > .modal-backdrop:last-child .macro-pw-row')].pop();
      const n = r.querySelector('.mp-name'), p = r.querySelector('.mp-pw'); n.value = ${JSON.stringify(name)}; n.dispatchEvent(new Event('input')); p.value = ${JSON.stringify(pw)}; p.dispatchEvent(new Event('input')); })()`);
    const paneOf = (id) => `[...S.panes.values()].find(p => p.cfg && p.cfg.id === ${JSON.stringify(id)})`;
    const modals = () => js(`document.querySelectorAll('#modal-root > .modal-backdrop').length`);
    try {
      await new Promise(r => server.listen(0, '127.0.0.1', r));
      const port = server.address().port;
      await wait(`typeof S !== 'undefined' && S.tabs.length > 0`);
      await js(`api.master.setup('Master-Test-1')`);
      await js(`saveSettings({ macros: [${JSON.stringify(MACRO)}] })`);

      // 1) Session-Editor: Bereich für SSH, Telnet, seriell, lokal – nicht für RDP
      for (const t of ['ssh', 'serial', 'local']) {
        await js(`newSessionDialog(${JSON.stringify(t)})`);
        await wait(top('[data-macro-pw]'));
        await js(`${top('.x')}.click()`);
      }
      await js(`newSessionDialog('rdp')`); await sleep(200);
      assert.equal(await js(`!!document.querySelector('.modal [data-macro-pw]')`), false);
      await js(`document.querySelector('.modal .x').click()`);

      // 2) Telnet-Session mit gespeichertem Passwort + weiterem Passwort „Enable“, Autostart-Makro
      await js(`newSessionDialog('telnet')`);
      await wait(top('[data-macro-pw]'));
      await setField('host', '127.0.0.1'); await setField('port', String(port)); await setField('name', 'FW A');
      await setField('password', 'geheim1');
      await js(`(() => { const a = ${top('input[name=autoLogin]')}; a.checked = false; a.dispatchEvent(new Event('change', { bubbles: true })); })()`);
      await js(`(() => { const s = ${top('select[name=macroId]')}; s.value = 'mac_login'; })()`);
      // reservierter Name wird abgelehnt
      await addPw('Passwort', 'x');
      await click('Speichern');
      await sleep(200);
      assert.equal(await modals(), 1, 'nicht gespeichert');
      assert.match(await js(`document.querySelector('#toast').textContent`), /gespeicherte Passwort der Session/);
      await js(`(() => { const r = [...document.querySelectorAll('#modal-root > .modal-backdrop:last-child .macro-pw-row')].pop(); const n = r.querySelector('.mp-name'); n.value = 'Enable'; n.dispatchEvent(new Event('input')); const p = r.querySelector('.mp-pw'); p.value = 'en@ble2'; p.dispatchEvent(new Event('input')); })()`);
      await shot('macropw-1-editor');
      await click('Speichern');
      await wait(`S.sessions.some(s => s.name === 'FW A')`);
      const a = await js(`S.sessions.find(s => s.name === 'FW A')`);
      await wait(`S.sessionPw[${JSON.stringify(a.id)}]`);
      assert.deepEqual(await js(`api.getSessionPasswords()`), { [a.id]: [{ name: 'Enable', password: 'en@ble2' }] });
      const raw = fs.readFileSync(path.join(ud, 'session-passwords.json'), 'utf8');
      assert.ok(!raw.includes('en@ble2') && raw.includes('"mp1:'), 'verschlüsselt: ' + raw);
      assert.ok(!fs.readFileSync(path.join(ud, 'sessions.json'), 'utf8').includes('en@ble2'), 'nicht in sessions.json');

      // 3) Verbinden: Autostart-Makro nutzt {{Passwort}} und {{Enable}} ohne Abfrage
      await js(`openSaved(S.sessions.find(s => s.name === 'FW A'), 'tab')`);
      await waitFor(() => conns.length === 1 && conns[0].lines.includes('show run'), 'Autostart');
      assert.deepEqual(conns[0].lines, ['geheim1', 'enable', 'en@ble2', 'show run']);
      assert.equal(await modals(), 0, 'keine Abfrage');

      // 4) Multi-Input: Session B ohne Passwörter → nur für B wird abgefragt, A behält die eigenen
      await js(`(async () => { const s = S.sessions.find(x => x.name === 'FW A'); delete s.macroId; await persistSessions(); })()`);
      await js(`(async () => { const s = { id: 'sess_b', type: 'telnet', host: '127.0.0.1', port: ${port}, name: 'FW B' }; S.sessions.push(s); await persistSessions(); })()`);
      await js(`${paneOf(a.id)}.restart()`);
      await waitFor(() => conns.length === 2, 'A neu');
      await js(`openSaved(S.sessions.find(s => s.id === 'sess_b'), 'tab')`);
      await waitFor(() => conns.length === 3, 'B');
      await wait(`${paneOf(a.id)}.state === 'running' && ${paneOf('sess_b')}.state === 'running'`);
      await sleep(300);
      await js(`(() => { runMacro(findMacro('mac_login'), [${paneOf(a.id)}, ${paneOf('sess_b')}]); return 0; })()`);
      await wait(top('.modal-body input'));
      const asked = await js(`[...document.querySelectorAll('#modal-root > .modal-backdrop:last-child .modal-body input')].map(i => i.name)`);
      assert.deepEqual(asked, ['v_Passwort', 'v_Enable']);
      assert.deepEqual(await js(`[...document.querySelectorAll('#modal-root > .modal-backdrop:last-child .modal-body input')].map(i => i.type)`), ['password', 'password'], 'verdeckt');
      assert.match(await js(`${top('.modal-body')}.textContent`), /Gilt nur für Panes, deren Session diesen Wert nicht gespeichert hat/);
      await shot('macropw-2-ask');
      await js(`(() => { const m = document.querySelector('#modal-root > .modal-backdrop:last-child'); m.querySelector('[name=v_Passwort]').value = 'tipp1'; m.querySelector('[name=v_Enable]').value = 'tipp2'; })()`);
      await click('Starten');
      await waitFor(() => conns[1].lines.includes('show run') && conns[2].lines.includes('show run'), 'Multi');
      assert.deepEqual(conns[1].lines, ['geheim1', 'enable', 'en@ble2', 'show run'], 'A: eigene Passwörter');
      assert.deepEqual(conns[2].lines, ['tipp1', 'enable', 'tipp2', 'show run'], 'B: abgefragte Werte');

      // 5) Bearbeiten zeigt die Passwörter, Entfernen löscht sie
      await js(`editSession(S.sessions.find(s => s.name === 'FW A'))`);
      await wait(top('.macro-pw-row'));
      assert.deepEqual(await js(`[...document.querySelectorAll('#modal-root > .modal-backdrop:last-child .macro-pw-row')].map(r => [r.querySelector('.mp-name').value, r.querySelector('.mp-pw').value, r.querySelector('.mp-pw').type])`), [['Enable', 'en@ble2', 'password']]);
      await js(`${top('.macro-pw-row .p-btn')}.click()`);
      await click('Speichern');
      await wait(`!S.sessionPw[${JSON.stringify(a.id)}]`);
      assert.deepEqual(await js(`api.getSessionPasswords()`), {});

      // 6) lokale Shell: {{Passwort}} als weiteres Passwort erlaubt; Duplizieren übernimmt es
      await js(`newSessionDialog('local')`);
      await wait(top('[data-macro-pw]'));
      await setField('name', 'Lokal');
      await addPw('Passwort', 'lokal1'); await addPw('Root', 'r00t');
      await click('Speichern');
      await wait(`S.sessions.some(s => s.name === 'Lokal')`);
      const l = await js(`S.sessions.find(s => s.name === 'Lokal')`);
      await wait(`S.sessionPw[${JSON.stringify(l.id)}]`);
      assert.deepEqual(await js(`sessionMacroVars(S.sessions.find(s => s.name === 'Lokal'))`), { Passwort: 'lokal1', Root: 'r00t' });
      await js(`(() => { const s = S.sessions.find(x => x.name === 'Lokal'); const c = clone(s); delete c.id; c.name = 'Lokal (Kopie)'; const n = saveSession(c); saveSessionPw(n.id, clone(S.sessionPw[s.id])); })()`);
      await wait(`S.sessions.some(s => s.name === 'Lokal (Kopie)') && S.sessionPw[S.sessions.find(s => s.name === 'Lokal (Kopie)').id]`);
      assert.equal((await js(`sessionMacroVars(S.sessions.find(s => s.name === 'Lokal (Kopie)'))`)).Root, 'r00t');

      // 7) Konfigurations-Export mit Passwörtern enthält die weiteren Passwörter (verschlüsselt), Import stellt sie wieder her
      const exp = path.join(ud, 'export.json');
      dialog.showSaveDialog = async () => ({ canceled: false, filePath: exp });
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [exp] });
      await js(`api.exportConfig({ includePasswords: true, passphrase: 'export-pw-1', ui: {} })`);
      const ex = fs.readFileSync(exp, 'utf8');
      assert.ok(!ex.includes('r00t') && !ex.includes('lokal1'), 'Export verschlüsselt');
      await js(`saveSessionPw(${JSON.stringify(l.id)}, [])`);
      assert.equal((await js(`api.getSessionPasswords()`))[l.id], undefined);
      await js(`api.pickImport()`);
      await js(`api.applyImport({ mode: 'merge', sessions: true, settings: false, ui: false, passphrase: 'export-pw-1' })`);
      assert.deepEqual((await js(`api.getSessionPasswords()`))[l.id], [{ name: 'Passwort', password: 'lokal1' }, { name: 'Root', password: 'r00t' }]);

      // 8) Ordner-Standard-Passwort gilt als {{Passwort}}, wenn die Session keines hat; RDP/Freigabe nie
      assert.deepEqual(await js(`(() => { S.folderPw = { Core: 'ordnerpw' }; return sessionMacroVars({ type: 'ssh', host: 'x', folder: 'Core/Sub' }); })()`), { Passwort: 'ordnerpw', Password: 'ordnerpw' });
      assert.deepEqual(await js(`sessionMacroVars({ type: 'rdp', host: 'x', password: 'p' })`), {});
      assert.deepEqual(await js(`sessionMacroVars({ type: 'share', host: 'x', password: 'p' })`), {});
      console.log('PASS macro passwords: {{Passwort}} from session, extra passwords per session, no prompt, per-pane in multi-input, encrypted local storage, name checks, folder default, duplicate, config export/import');
      server.close();
      app.exit(0);
    } catch (e) {
      console.error(e);
      await shot('macropw-fail');
      server.close();
      app.exit(1);
    }
  });
});
require('../src/main');
