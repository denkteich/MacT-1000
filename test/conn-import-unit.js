'use strict';
// Test: Import aus mRemoteNG (confCons.xml: GCM/CBC, Vererbung, Master-Passwort, voll verschlüsselt) und .rdp-Dateien
const assert = require('assert');
const crypto = require('crypto');
const c = require('../src/conn-import');

// Verschlüsselung wie mRemoteNG (AES-256-GCM, PBKDF2-SHA1, Salt = AAD; Ausgabe Salt|Nonce|Daten|Tag)
function gcm(plain, pw = 'mR3m', iter = 1000) {
  const salt = crypto.randomBytes(16), nonce = crypto.randomBytes(16);
  const key = crypto.pbkdf2Sync(pw, salt, iter, 32, 'sha1');
  const e = crypto.createCipheriv('aes-256-gcm', key, nonce, { authTagLength: 16 });
  e.setAAD(salt);
  const body = Buffer.concat([e.update(plain, 'utf8'), e.final()]);
  return Buffer.concat([salt, nonce, body, e.getAuthTag()]).toString('base64');
}
function cbc(plain, pw = 'mR3m') {
  const iv = crypto.randomBytes(16), key = crypto.createHash('md5').update(pw).digest();
  const e = crypto.createCipheriv('aes-128-cbc', key, iv);
  return Buffer.concat([iv, e.update(plain, 'utf8'), e.final()]).toString('base64');
}
const node = (a, inner) => `<Node ${Object.entries(a).map(([k, v]) => `${k}="${v}"`).join(' ')}${inner === undefined ? ' />' : `>${inner}</Node>`}`;
const conf = (nodes, pw = 'mR3m', extra = '') =>
  `<?xml version="1.0" encoding="utf-8"?>\n<mrng:Connections xmlns:mrng="http://mremoteng.org" Name="Connections" EncryptionEngine="AES" BlockCipherMode="GCM" KdfIterations="1000" FullFileEncryption="False" Protected="${gcm('ThisIsNotProtected', pw)}" ConfVersion="2.6"${extra}>\n${nodes}\n</mrng:Connections>`;

(() => {
  const tree =
    node({ Name: 'Core &amp; Netz', Type: 'Container', Username: 'admin', Password: gcm('ordnerpw'), Domain: 'FIRMA', Protocol: 'SSH2', Port: '22', InheritUsername: 'False' },
      node({ Name: 'fw01', Type: 'Connection', Hostname: '10.0.0.1', Protocol: 'SSH2', Port: '22', Username: '', Password: '', InheritUsername: 'True', InheritPassword: 'True' }) +
      node({ Name: 'sw01', Type: 'Connection', Hostname: 'sw01.firma.de', Protocol: 'Telnet', Port: '23', Username: 'op', Password: gcm('telnetpw') }) +
      node({ Name: 'dc01', Type: 'Connection', Hostname: 'dc01', Protocol: 'RDP', Port: '3390', Username: 'max', Domain: 'FIRMA', Password: gcm('rdppw'), UseConsoleSession: 'True', RedirectDiskDrives: 'True', RedirectSound: 'BringToThisComputer', Resolution: 'Res1920x1080', RDGatewayUsageMethod: 'Always', RDGatewayHostname: 'gw.firma.de' }) +
      node({ Name: 'vnc01', Type: 'Connection', Hostname: 'vnc01', Protocol: 'VNC', Port: '5900' }) +
      node({ Name: 'raw01', Type: 'Connection', Hostname: 'ts01', Protocol: 'RAW', Port: '2001' })) +
    node({ Name: 'leer', Type: 'Connection', Hostname: '', Protocol: 'SSH2' }) +
    node({ Name: 'root-ssh', Type: 'Connection', Hostname: '-oProxyCommand=x', Protocol: 'SSH2' });
  // Standard-Master-Passwort
  let r = c.analyzeMremoteng(conf(tree));
  assert.ok(r.recognized && !r.failed && !r.masterNeeded);
  assert.strictEqual(r.skipped, 3, 'VNC, ohne Host, ungültiger Host');
  const by = Object.fromEntries(r.sessions.map(s => [s.name, s]));
  assert.deepStrictEqual(by.fw01, { name: 'fw01', folder: 'mremoteng_import/Core & Netz', type: 'ssh', host: '10.0.0.1', port: 22, username: 'admin', password: 'ordnerpw' });
  assert.deepStrictEqual(by.sw01, { name: 'sw01', folder: 'mremoteng_import/Core & Netz', type: 'telnet', host: 'sw01.firma.de', port: 23, username: 'op', password: 'telnetpw', autoLogin: true });
  assert.deepStrictEqual(by.dc01, { name: 'dc01', folder: 'mremoteng_import/Core & Netz', type: 'rdp', host: 'dc01', port: 3390, username: 'max', domain: 'FIRMA', gateway: 'gw.firma.de', adminSession: true, redirectDrives: true, audio: true, resolution: '1920x1080', password: 'rdppw' });
  assert.strictEqual(by.raw01.type, 'telnet'); assert.strictEqual(by.raw01.rawMode, true); assert.strictEqual(by.raw01.port, 2001);

  // eigenes Master-Passwort: ohne → Verbindungen ohne Passwörter; falsch → Fehler; richtig → mit Passwörtern
  const own = conf(node({ Name: 'x', Type: 'Connection', Hostname: 'x1', Protocol: 'SSH2', Username: 'u', Password: gcm('geheim', 'M4ster!') }), 'M4ster!');
  r = c.analyzeMremoteng(own);
  assert.ok(!r.failed && r.masterNeeded && r.sessions.length === 1 && !r.sessions[0].password);
  r = c.analyzeMremoteng(own, 'falsch');
  assert.ok(r.failed && r.masterNeeded);
  r = c.analyzeMremoteng(own, 'M4ster!');
  assert.ok(!r.failed && !r.masterNeeded && r.sessions[0].password === 'geheim');

  // ältere Datei (CBC)
  const old = `<Connections Name="Connections" Protected="${cbc('ThisIsNotProtected')}" ConfVersion="2.5">${node({ Name: 'alt', Type: 'Connection', Hostname: 'alt1', Protocol: 'SSH2', Username: 'u', Password: cbc('altpw') })}</Connections>`;
  r = c.analyzeMremoteng(old);
  assert.strictEqual(r.sessions[0].password, 'altpw');

  // komplett verschlüsselte Datei
  const inner = node({ Name: 'geheim', Type: 'Connection', Hostname: 'g1', Protocol: 'SSH2', Username: 'u', Password: gcm('pw2', 'M4ster!') });
  const full = conf(gcm(inner, 'M4ster!'), 'M4ster!', '').replace('FullFileEncryption="False"', 'FullFileEncryption="True"');
  assert.ok(c.analyzeMremoteng(full).masterNeeded);
  r = c.analyzeMremoteng(full, 'M4ster!');
  assert.strictEqual(r.sessions[0].name, 'geheim'); assert.strictEqual(r.sessions[0].password, 'pw2');

  assert.strictEqual(c.analyzeMremoteng('<html/>').recognized, false);

  // .rdp-Dateien
  const rdp = c.analyzeRdpFiles([
    { name: 'Server A.rdp', text: '\uFEFFscreen mode id:i:1\r\nfull address:s:srv-a.firma.de:3391\r\nusername:s:FIRMA\\max\r\ngatewayhostname:s:gw.firma.de\r\ngatewayusagemethod:i:1\r\ndynamic resolution:i:1\r\nredirectclipboard:i:0\r\naudiomode:i:0\r\ndrivestoredirect:s:*\r\nadministrative session:i:1\r\nauthentication level:i:0\r\nuse multimon:i:1\r\npassword 51:b:01000000D08C9DDF\r\n' },
    { name: 'b.rdp', text: 'full address:s:[fe80::1]:3392\nusername:s:anna\ndomain:s:LAB\ndesktopwidth:i:1600\ndesktopheight:i:1000\n' },
    { name: 'kaputt.rdp', text: 'nichts' }
  ]);
  assert.strictEqual(rdp.skipped, 1); assert.strictEqual(rdp.encrypted, 1);
  assert.deepStrictEqual(rdp.sessions[0], { name: 'Server A', folder: 'rdp_import', type: 'rdp', host: 'srv-a.firma.de', port: 3391, domain: 'FIRMA', username: 'max', gateway: 'gw.firma.de', resolution: 'dynamic', multimon: true, clipboard: false, audio: true, redirectDrives: true, adminSession: true, ignoreCert: true });
  assert.deepStrictEqual(rdp.sessions[1], { name: 'b', folder: 'rdp_import', type: 'rdp', host: 'fe80::1', port: 3392, username: 'anna', domain: 'LAB', resolution: '1600x1000' });
  console.log('PASS conn-import: mRemoteNG (GCM/CBC, inheritance, master password, full-file encryption), .rdp files');
})();
