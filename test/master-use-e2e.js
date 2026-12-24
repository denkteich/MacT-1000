'use strict';
/* E2E: Masterpasswort bei der ersten Nutzung eines gespeicherten Passworts (ab 1.9.24)
 * - beim Start keine Eingabe: der wartende Aufruf von außen läuft ohne zweite Abfrage
 * - Verbinden fragt mit Zeitlimit; danach geht es ohne Passwort weiter, Aufrufe von außen warten nicht noch einmal
 * - gleichzeitige Verbindungen teilen sich eine Abfrage; Session-, Ordner- und Makro-Passwörter; Ablehnen gilt
 * - Server: gesperrtes Passwort bleibt gespeichert, wenn der SFTP-Server nur mit Schlüssel startet
 * Aufruf: electron test/master-use-e2e.js   (MACT_SHOTS=Ordner für Bildschirmfotos) */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { app } = require('electron');
const { Vault } = require('../src/vault');
const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'mact-master-use-e2e-'));
app.setPath('userData', ud);
process.env.MACT_UPDATE_DELAY = '600000';
const shots = process.env.MACT_SHOTS || '';
const noop = () => {};
const pty = require.resolve('node-pty');
require.cache[pty] = { id: pty, filename: pty, loaded: true, exports: { spawn: () => ({ onData: noop, onExit: noop, resize: noop, write: noop, kill: noop }) } };
const MP = 'Master-e2e-1';
const WAIT = 2;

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
    const prompt = top('[name=masterPw]');
    const pane = (i) => `[...S.panes.values()][${i}]`;
    const unlock = async () => { await setField('masterPw', MP); await click('Entsperren'); await wait(closed); };
    const lock = async () => { await js(`runCommand('masterPassword')`); await wait(top('[name=masterNew]')); await click('Jetzt sperren'); await wait(`${closed} && MASTER.status.locked && S.sessions[0].passwordLocked`); };
    const open = (id) => js(`(openSaved(S.sessions.find(s => s.id === '${id}'), 'tab'), 1)`);
    const external = (name) => app.emit('open-url', { preventDefault: noop }, 'mact1000://session/' + name);
    try {
      // 1) Start: Zeit läuft ab, der Aufruf von außen fragt nicht sofort noch einmal
      await wait(prompt);
      await wait(`${closed} && S.panes.size === 1 && ${pane(0)}.state === 'running'`);
      assert.equal(await js(`${pane(0)}.cfg.id`), 's1');
      assert.equal(await js(`${pane(0)}.cfg.password || ''`), '');

      // 2) Session ohne gespeichertes Passwort: keine Abfrage
      await open('s3'); await wait(`${pane(1)}.state === 'running'`);
      assert.ok(await js(closed));

      // 3) erste Nutzung: Abfrage mit Zeitlimit, die Verbindung wartet und läuft dann ohne Passwort
      await open('s1'); await wait(prompt);
      assert.match(await js(`${top('.master-form')}.textContent`), /„FW“ ist ein Passwort gespeichert/);
      assert.match(await js(`${top('.master-count')}.textContent`), /in \d+ s ohne/);
      assert.equal(await js(`${pane(2)}.sessionId`), null);
      await shot('master-use-1');
      await wait(`${closed} && ${pane(2)}.state === 'running'`);
      assert.equal(await js(`${pane(2)}.cfg.password || ''`), '');

      // 4) danach warten Aufrufe von außen nicht noch einmal
      external('FW'); await wait(`S.panes.size === 4 && ${pane(3)}.state === 'running'`);
      assert.ok(await js(closed));

      // 5) zwei Verbindungen teilen sich eine Abfrage (Session- und Ordner-Passwort); geschlossenes Pane startet nicht
      await open('s2'); await open('s1'); await open('s1'); await wait(prompt);
      assert.equal(await js(`document.querySelectorAll('.master-form').length`), 1);
      await js(`(S.closedPane = ${pane(6)}, S.closedPane.destroy(), 1)`);
      await unlock();
      await wait(`${pane(4)}.state === 'running' && ${pane(5)}.state === 'running'`);
      assert.equal(await js(`${pane(4)}.cfg.password`), 'ordner-e2e');
      assert.equal(await js(`${pane(5)}.cfg.password`), 'geheim-e2e');
      assert.equal(await js(`S.closedPane.sessionId`), null);

      // 6) nach dem Sperren fragt auch ein Aufruf von außen wieder
      await lock();
      external('FW'); await wait(prompt); await unlock();
      await wait(`S.panes.size === 7 && ${pane(6)}.state === 'running'`);
      assert.equal(await js(`${pane(6)}.cfg.password`), 'geheim-e2e');

      // 7) Makro mit weiterem Passwort der Session; Ablehnen gilt bis zum nächsten Sperren
      await lock();
      await js(`(runMacro({ id: 'm1', name: 'Enable', steps: [{ t: 'send', text: '{{Enable}}' }] }, [${pane(5)}]), 1)`);
      await wait(prompt); await click('Ohne Passwörter weiter');
      await wait(top('[name=v_Enable]')); await click('Abbrechen'); await wait(closed);
      await open('s1'); await wait(`S.panes.size === 8 && ${pane(7)}.state === 'running'`);
      assert.ok(await js(closed));

      // 8) SFTP-Server nur mit Schlüssel: Abfrage läuft ab, das gesperrte Passwort bleibt gespeichert
      const enc = () => JSON.parse(fs.readFileSync(path.join(ud, 'settings.json'), 'utf8')).servers.ssh.passwordEnc;
      const before = enc();
      const key = 'ssh-ed25519 ' + Buffer.concat([Buffer.from([0, 0, 0, 11]), Buffer.from('ssh-ed25519'), Buffer.from([0, 0, 0, 32]), Buffer.alloc(32, 7)]).toString('base64');
      js(`api.srv.start('ssh', { root: ${JSON.stringify(ud)}, port: 42822, host: '127.0.0.1', user: 'u', authorizedKeys: ${JSON.stringify(key)} }).then(() => { S.srvDone = 'ok'; }, e => { S.srvDone = String(e); })`).catch(noop);
      await wait(prompt);
      await wait(`S.srvDone`);
      assert.equal(await js('S.srvDone'), 'ok');
      assert.equal(enc(), before);
      await js(`api.srv.stop('ssh')`);
      console.log('PASS master password on first use: timeout, shared prompt, folder/macro passwords, external calls, decline, server');
      app.exit(0);
    } catch (e) {
      console.error(e);
      await shot('master-use-fail');
      app.exit(1);
    }
  });
});
(async () => {
  // Ausgangslage: Masterpasswort festgelegt, eine Session mit gespeichertem Passwort
  const v = new Vault(() => ud);
  await v.setup(MP);
  fs.writeFileSync(path.join(ud, 'sessions.json'), JSON.stringify([
    { id: 's1', name: 'FW', type: 'ssh', host: '10.0.0.1', passwordEnc: v.seal('geheim-e2e') },
    { id: 's2', name: 'SW', type: 'ssh', host: '10.0.0.2', folder: 'RZ/Core' },
    { id: 's3', name: 'Offen', type: 'ssh', host: '10.0.0.3' }]));
  fs.writeFileSync(path.join(ud, 'folder-passwords.json'), JSON.stringify({ RZ: v.seal('ordner-e2e') }));
  fs.writeFileSync(path.join(ud, 'session-passwords.json'), JSON.stringify({ s1: [{ name: 'Enable', value: v.seal('enable-e2e') }] }));
  fs.writeFileSync(path.join(ud, 'settings.json'), JSON.stringify({ masterTimeout: WAIT, language: process.env.MACT_LANG || 'de',
    servers: { ssh: { user: 'u', port: 42822, passwordEnc: v.seal('server-e2e') } } }));
  require('../src/main');
  app.emit('open-url', { preventDefault: noop }, 'mact1000://session/FW');
})();
