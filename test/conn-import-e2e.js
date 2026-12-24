'use strict';
/* E2E: mRemoteNG-Konfiguration + .rdp-Dateien über den Import-Dialog übernehmen (Vorschau, Master-Passwort, Import) */
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const electron = require('electron');
const { app } = electron;
const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'mact-connimp-'));
app.setPath('userData', ud);
process.env.MACT_UPDATE_DELAY = '600000';
// Passwortverschlüsselung ohne macOS-Schlüsselbund (keine Systemabfrage im Test)
const testKey = crypto.randomBytes(32);
const { safeStorage } = electron;
safeStorage.isEncryptionAvailable = () => true;
safeStorage.getSelectedStorageBackend = () => 'test';
safeStorage.encryptString = value => {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', testKey, iv);
  const bytes = Buffer.concat([c.update(value, 'utf8'), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), bytes]);
};
safeStorage.decryptString = data => {
  const c = crypto.createDecipheriv('aes-256-gcm', testKey, data.subarray(0, 12));
  c.setAuthTag(data.subarray(12, 28));
  return Buffer.concat([c.update(data.subarray(28)), c.final()]).toString('utf8');
};
const shots = process.env.MACT_SHOTS || '';
const noop = () => {};
const pty = require.resolve('node-pty');
require.cache[pty] = { id: pty, filename: pty, loaded: true, exports: { spawn: () => ({ onData: noop, onExit: noop, resize: noop, write: noop, kill: noop }) } };

function gcm(plain, pw) {
  const salt = crypto.randomBytes(16), nonce = crypto.randomBytes(16);
  const key = crypto.pbkdf2Sync(pw, salt, 1000, 32, 'sha1');
  const e = crypto.createCipheriv('aes-256-gcm', key, nonce, { authTagLength: 16 }); e.setAAD(salt);
  const body = Buffer.concat([e.update(plain, 'utf8'), e.final()]);
  return Buffer.concat([salt, nonce, body, e.getAuthTag()]).toString('base64');
}
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mact-connimp-files-'));
const M = 'Geheim#1';
fs.writeFileSync(path.join(dir, 'confCons.xml'), `<?xml version="1.0" encoding="utf-8"?>
<mrng:Connections xmlns:mrng="http://mremoteng.org" Name="Connections" BlockCipherMode="GCM" EncryptionEngine="AES" KdfIterations="1000" FullFileEncryption="False" Protected="${gcm('ThisIsProtected', M)}" ConfVersion="2.6">
  <Node Name="Firewalls" Type="Container" Username="admin" Password="${gcm('fwpass', M)}" Protocol="SSH2" Port="22">
    <Node Name="pa-fw01" Type="Connection" Hostname="10.1.1.1" Protocol="SSH2" Port="22" InheritUsername="True" InheritPassword="True" />
  </Node>
  <Node Name="jump" Type="Connection" Hostname="jump.firma.de" Protocol="RDP" Port="3389" Username="FIRMA\\max" Password="${gcm('rdp!', M)}" />
</mrng:Connections>`);
fs.writeFileSync(path.join(dir, 'Server A.rdp'), 'full address:s:srv-a.firma.de\r\nusername:s:anna\r\n');
fs.writeFileSync(path.join(dir, 'b.rdp'), Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('full address:s:srv-b:3391\r\n', 'utf16le')]));
electron.dialog.showOpenDialog = async () => ({ canceled: false, filePaths: ['confCons.xml', 'Server A.rdp', 'b.rdp'].map(f => path.join(dir, f)) });

app.on('browser-window-created', (_event, win) => {
  win.webContents.once('did-finish-load', async () => {
    const js = code => win.webContents.executeJavaScript(code);
    const wait = async code => { for (let i = 0; i < 80; i++) { if (await js(`!!(${code})`)) return; await new Promise(r => setTimeout(r, 75)); } throw new Error('timeout: ' + code); };
    const shot = async (name) => { if (!shots) return; await new Promise(r => setTimeout(r, 250)); fs.writeFileSync(path.join(shots, name + '.png'), (await win.webContents.capturePage()).toPNG()); };
    const btn = (label) => js(`[...document.querySelectorAll('.modal-foot .btn')].find(b => b.textContent === ${JSON.stringify(label)}).click(); 0`);
    const statusText = () => js(`document.querySelector('.modal [role=status]').textContent`);
    try {
      await wait(`typeof S !== 'undefined' && S.tabs.length > 0`);
      await js(`api.master.setup('Master-Test-1')`);
      await js(`runCommand('importConnections')`);
      await wait(`document.querySelector('.modal input[type=password]')`);
      assert.match(await js(`document.querySelector('.modal .modal-head, .modal h2, .modal')?.textContent`), /mRemoteNG \/ RDP-Dateien importieren/);
      // ohne Master-Passwort: Verbindungen ohne Passwörter
      await btn('Importvorschau prüfen');
      await wait(`document.querySelector('.modal [role=status]').textContent.includes('neu')`);
      assert.match(await statusText(), /4 neu, 0 vorhanden, 0 nicht unterstützt/);
      assert.match(await statusText(), /eigenen Master-Passwort geschützt/);
      // falsches Master-Passwort → Import gesperrt
      await js(`(() => { const m = document.querySelector('.modal input[type=password]'); m.value = 'falsch'; m.dispatchEvent(new Event('input')); })()`);
      await btn('Importvorschau prüfen');
      await wait(`document.querySelector('.modal [role=status]').textContent.includes('nicht entschlüsselt')`);
      assert.equal(await js(`[...document.querySelectorAll('.modal-foot .btn')].at(-1).disabled`), true);
      // richtiges Master-Passwort
      await js(`(() => { const m = document.querySelector('.modal input[type=password]'); m.value = ${JSON.stringify(M)}; m.dispatchEvent(new Event('input')); })()`);
      await btn('Importvorschau prüfen');
      await wait(`document.querySelectorAll('.modal .csv-table tr').length === 5`);
      assert.doesNotMatch(await statusText(), /Master-Passwort/);
      const rows = await js(`[...document.querySelectorAll('.modal .csv-table tr')].slice(1).map(r => [...r.children].map(c => c.textContent).join('|'))`);
      assert.deepEqual(rows, [
        'mremoteng_import/Firewalls|pa-fw01|SSH|10.1.1.1|ja',
        'mremoteng_import|jump|RDP|jump.firma.de|ja',
        'rdp_import|Server A|RDP|srv-a.firma.de|',
        'rdp_import|b|RDP|srv-b|']);
      await shot('conn-import-preview');
      await btn('Importieren');
      await wait(`S.sessions.length === 4`);
      const saved = await js(`api.getSessions()`);
      const fw = saved.find(s => s.name === 'pa-fw01'), jump = saved.find(s => s.name === 'jump'), b = saved.find(s => s.name === 'b');
      assert.equal(fw.username, 'admin'); assert.equal(fw.password, 'fwpass');
      assert.equal(jump.domain, 'FIRMA'); assert.equal(jump.username, 'max'); assert.equal(jump.password, 'rdp!');
      assert.equal(b.port, 3391);
      assert.ok(!fs.readFileSync(path.join(ud, 'sessions.json'), 'utf8').includes('fwpass'), 'Passwort nicht im Klartext');
      // zweiter Import: alles schon vorhanden
      await js(`runCommand('importConnections')`);
      await wait(`document.querySelector('.modal input[type=password]')`);
      await js(`(() => { const m = document.querySelector('.modal input[type=password]'); m.value = ${JSON.stringify(M)}; })()`);
      await btn('Importvorschau prüfen');
      await wait(`document.querySelector('.modal [role=status]').textContent.includes('vorhanden')`);
      assert.match(await statusText(), /0 neu, 4 vorhanden/);
      console.log('PASS conn-import e2e: mRemoteNG with master password + .rdp files (UTF-16), preview, import, duplicates');
      app.exit(0);
    } catch (e) {
      console.error(e);
      await shot('conn-import-fail');
      app.exit(1);
    }
  });
});
require('../src/main');
