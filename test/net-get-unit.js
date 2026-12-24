'use strict';
/* Unit (node): net-get ohne Electron (Node http) – Weiterleitungen, Host-Prüfung, Download mit SHA-256, Abbruch, Fehlermeldungen */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const netGet = require('../src/net-get');

const payload = crypto.randomBytes(200000);
const sha = crypto.createHash('sha256').update(payload).digest('hex');
const srv = http.createServer((req, res) => {
  if (req.url === '/text') { res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('Grüße ' + req.headers['user-agent']); }
  if (req.url === '/moved') { res.writeHead(302, { Location: '/releases/tag/v2.0.0' }); return res.end(); }
  if (req.url === '/a') { res.writeHead(301, { Location: '/b' }); return res.end(); }
  if (req.url === '/b') { res.writeHead(302, { Location: '/file' }); return res.end(); }
  if (req.url === '/file') { res.writeHead(200, { 'Content-Length': payload.length }); return res.end(payload); }
  if (req.url === '/loop') { res.writeHead(302, { Location: '/loop' }); return res.end(); }
  if (req.url === '/short') { res.writeHead(200, { 'Content-Length': 5000 }); res.write(Buffer.alloc(100)); return setTimeout(() => res.socket.destroy(), 50); }
  if (req.url === '/stall') { res.writeHead(200, { 'Content-Length': 5000 }); return res.write(Buffer.alloc(10)); }
  res.writeHead(404); res.end();
}).listen(0, '127.0.0.1', async () => {
  const base = `http://127.0.0.1:${srv.address().port}`;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mact-netget-unit-'));
  try {
    assert.strictEqual(netGet.usesChromium(), false);
    const t = await netGet.getText(base + '/text', { headers: { 'User-Agent': 'MacT-1000/1.2.3' } });
    assert.strictEqual(t.status, 200); assert.strictEqual(t.body, 'Grüße MacT-1000/1.2.3');
    const m = await netGet.getText(base + '/moved');
    assert.strictEqual(m.status, 302); assert.strictEqual(m.location, base + '/releases/tag/v2.0.0'); assert.strictEqual(m.body, '');

    const hex = await netGet.download(base + '/a', path.join(tmp, 'f'), { allowUrl: () => null }).promise;
    assert.strictEqual(hex, sha);
    await assert.rejects(netGet.download(base + '/loop', path.join(tmp, 'g'), { maxRedirects: 3 }).promise, /Zu viele Weiterleitungen/);
    await assert.rejects(netGet.download(base + '/a', path.join(tmp, 'h'), { allowUrl: (u) => (u.pathname === '/a' ? null : 'nicht erlaubt: ' + u.pathname) }).promise, /nicht erlaubt: \/b/);
    await assert.rejects(netGet.download(base + '/missing', path.join(tmp, 'i')).promise, /nicht gefunden \(404\)/);
    await assert.rejects(netGet.download(base + '/short', path.join(tmp, 'j')).promise, /abgebrochen|unvollständig|aborted|socket hang up/i);
    await assert.rejects(netGet.download(base + '/stall', path.join(tmp, 'k'), { timeout: 300 }).promise, /Zeitüberschreitung beim Download/);
    const d = netGet.download(base + '/stall', path.join(tmp, 'l'), { timeout: 5000 });
    setTimeout(() => d.abort(), 100);
    await assert.rejects(d.promise, /abgebrochen/);

    // Fehlermeldungen für Node- und Chromium-Fehler
    assert.match(netGet.friendlyError(new Error('net::ERR_CERT_AUTHORITY_INVALID')), /Zertifikatsfehler/);
    assert.match(netGet.friendlyError(Object.assign(new Error('unable to get local issuer certificate'), { code: 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY' })), /Zertifikatsfehler/);
    assert.match(netGet.friendlyError(new Error('net::ERR_NAME_NOT_RESOLVED')), /nicht erreichbar/);
    assert.match(netGet.friendlyError(new Error('net::ERR_PROXY_CONNECTION_FAILED')), /Proxy-Fehler/);
    assert.match(netGet.friendlyError(new Error('net::ERR_CONNECTION_RESET')), /fehlgeschlagen/);
    assert.strictEqual(netGet.friendlyError(new Error('Download nur von GitHub erlaubt: x')), 'Download nur von GitHub erlaubt: x');
    console.log('PASS net-get (node): text, manual redirect, followed redirects with host check, SHA-256 download, truncated, timeout, cancel, error messages');
    srv.close();
  } catch (e) {
    console.error(e);
    process.exit(1);
  }
});
