'use strict';
/* E2E: Masterpasswort (ab 1.9.21)
 * - Start mit gesperrten Passwörtern: Abfrage mit Zeitlimit, Eingaben starten die Zeit neu, danach läuft ein
 *   wartender Aufruf von außen ohne Masterpasswort
 * - Entsperren über das Menü (falsch/richtig), Sperren, Abfrage beim Speichern eines Passworts (abbrechen/entsperren)
 * - Wartezeit in den Einstellungen
 * Aufruf: electron test/master-e2e.js   (MACT_SHOTS=Ordner für Bildschirmfotos) */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { app } = require('electron');
const { Vault } = require('../src/vault');
const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'mact-master-e2e-'));
app.setPath('userData', ud);
process.env.MACT_UPDATE_DELAY = '600000';
const shots = process.env.MACT_SHOTS || '';
const noop = () => {};
const pty = require.resolve('node-pty');
require.cache[pty] = { id: pty, filename: pty, loaded: true, exports: { spawn: () => ({ onData: noop, onExit: noop, resize: noop, write: noop, kill: noop }) } };
const MP = 'Master-e2e-1';
const WAIT = 3;

app.on('browser-window-created', (_event, win) => {
  win.webContents.once('did-finish-load', async () => {
    const js = code => win.webContents.executeJavaScript(code);
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    const wait = async (code, n = 120) => { for (let i = 0; i < n; i++) { if (await js(`!!(${code})`)) return; await sleep(75); } throw new Error('timeout: ' + code); };
    const shot = async (name) => { if (!shots) return; await sleep(250); fs.writeFileSync(path.join(shots, name + '.png'), (await win.webContents.capturePage()).toPNG()); };
    const top = (sel) => `document.querySelector('#modal-root > .modal-backdrop:last-child ${sel}')`;
    const click = (label) => js(`(() => { const b = [...document.querySelectorAll('#modal-root > .modal-backdrop:last-child .modal-foot .btn')].find(b => b.textContent === ${JSON.stringify(label)}); if (!b) throw new Error('Knopf fehlt: ' + ${JSON.stringify(label)}); b.click(); })()`);
    const setField = (name, v) => js(`(() => { const i = ${top(`[name=${name}]`)}; i.value = ${JSON.stringify(v)}; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    const closed = `!document.querySelector('.modal')`;
    const saved = () => js(`(S.sessions.find(s => s.id === 's1') || {}).password || ''`);
    try {
      // 1) Abfrage beim Start; der Aufruf von außen wartet
      await wait(top('[name=masterPw]'));
      const t0 = Date.now();
      assert.equal(await js('S.tabs.length'), 0);
      assert.match(await js(`${top('.master-count')}.textContent`), /in \d+ s ohne gespeicherte Passwörter weiter/);
      await shot('master-1-start');
      await sleep(1500);
      await setField('masterPw', 'x'); // Tippen startet die Zeit neu
      await sleep(WAIT * 1000 - 1000);
      assert.ok(await js(`!!${top('[name=masterPw]')}`), 'Zeit läuft nach einer Eingabe neu');
      await wait(closed);
      assert.ok(Date.now() - t0 < 12000);
      await wait('S.tabs.length === 1');
      assert.equal(await js(`[...S.panes.values()][0].cfg.type`), 'local', 'Aufruf von außen läuft ohne Masterpasswort');
      assert.equal(await js(`[...S.panes.values()][0].cfg.name || S.tabs[0].customTitle`), 'Extern');
      assert.equal(await saved(), '');
      assert.equal(await js(`document.querySelector('#master-ind').hidden`), false);

      // 2) später entsperren
      await js(`runCommand('masterPassword')`);
      await wait(top('[name=masterPw]'));
      await setField('masterPw', 'falsch-falsch'); await click('Entsperren');
      await wait(`/falsch/.test(${top('.master-err')}.textContent)`);
      await setField('masterPw', MP); await click('Entsperren');
      await wait(closed);
      await wait(`(S.sessions.find(s => s.id === 's1') || {}).password === 'geheim-e2e'`);
      assert.equal(await js(`document.querySelector('#master-ind').hidden`), true);

      // 3) sperren; Speichern eines Passworts fragt nach dem Masterpasswort
      await js(`runCommand('masterPassword')`);
      await wait(top('[name=masterNew]'));
      await shot('master-2-aendern');
      await click('Jetzt sperren');
      await wait(closed); await wait(`!S.sessions[0].password && S.sessions[0].passwordLocked`);
      const edit = async (v) => { await js(`editSession(S.sessions[0])`); await wait(top('[name=password]')); await setField('password', v); await click('Speichern'); await wait(top('[name=masterPw]')); };
      await edit('neu-1');
      await click('Abbrechen');
      await wait(closed);
      await wait(`/nicht gespeichert/.test(document.querySelector('#toast').textContent)`);
      await sleep(2100);
      await edit('neu-2');
      await shot('master-3-speichern');
      await setField('masterPw', MP); await click('Entsperren');
      await wait(`${closed} && S.sessions[0].password === 'neu-2'`);
      assert.ok(!fs.readFileSync(path.join(ud, 'sessions.json'), 'utf8').includes('neu-2'));

      // 4) Wartezeit einstellen
      await js(`runCommand('settings')`);
      await wait(top('[name=masterTimeout]'));
      assert.equal(await js(`${top('[name=masterTimeout]')}.value`), String(WAIT));
      await shot('master-4-einstellungen');
      await setField('masterTimeout', '45'); await click('Speichern');
      await wait(closed); await sleep(200);
      assert.equal(JSON.parse(fs.readFileSync(path.join(ud, 'settings.json'), 'utf8')).masterTimeout, 45);

      // 5) vergessen → zurücksetzen → neu festlegen
      await js(`runCommand('masterPassword')`); await wait(top('[name=masterNew]'));
      await click('Vergessen…'); await wait(top('.confirm-text')); await click('Passwörter löschen');
      await wait(closed); await wait(`!S.sessions[0].password && !MASTER.status.configured`);
      assert.equal(await js(`S.sessions[0].name`), 'FW');
      await js(`runCommand('masterPassword')`); await wait(top('[name=masterNew2]'));
      await setField('masterNew', 'kurz'); await click('Festlegen');
      await wait(`/mindestens 8/.test(${top('.master-err')}.textContent)`);
      await shot('master-5-festlegen');
      await setField('masterNew', 'Ganz-neu-123'); await setField('masterNew2', 'Ganz-neu-123'); await click('Festlegen');
      await wait(closed); await wait('MASTER.status.unlocked');
      console.log('PASS master password: startup prompt with timeout, external call runs, unlock/lock/reset, prompt on save, setting');
      app.exit(0);
    } catch (e) {
      console.error(e);
      await shot('master-fail');
      app.exit(1);
    }
  });
});
(async () => {
  // Ausgangslage: Masterpasswort festgelegt, eine Session mit gespeichertem Passwort
  const v = new Vault(() => ud);
  await v.setup(MP);
  fs.writeFileSync(path.join(ud, 'sessions.json'), JSON.stringify([{ id: 's1', name: 'FW', type: 'ssh', host: '10.0.0.1', passwordEnc: v.seal('geheim-e2e') }]));
  fs.writeFileSync(path.join(ud, 'settings.json'), JSON.stringify({ masterTimeout: WAIT, language: process.env.MACT_LANG || 'de' }));
  require('../src/main');
  app.emit('open-url', { preventDefault: noop }, 'mact1000://local?title=Extern');
})();
