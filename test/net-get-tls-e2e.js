'use strict';
/*
 * E2E (Electron): Update-Prüfung und Download hinter einer Firewall mit TLS-Entschlüsselung.
 * Ein lokaler HTTPS-Server liefert ein Zertifikat einer eigenen CA („MacT-1000 Test Firewall CA“) – wie eine
 * Palo Alto mit SSL Forward Proxy. Diese CA kennt nur „das System“: hier nachgestellt mit setCertificateVerifyProc
 * der Update-Sitzung (in echt: Schlüsselbund bzw. Windows-Zertifikatsspeicher, in dem die Firewall-CA verteilt ist).
 *  - Node https (bisheriger Weg) lehnt das Zertifikat ab → TLS-Fehler, den die Firewall als Pinning/Decrypt-Fehler sieht
 *  - net-get (Chromium) prüft gegen das System: ohne vertraute CA Zertifikatsfehler, mit vertrauter CA klappt alles
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const https = require('node:https');
const crypto = require('node:crypto');
const { app } = require('electron');
app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), 'mact-netget-')));

const fx = path.join(__dirname, 'fixtures', 'tls');
const payload = crypto.randomBytes(3 * 1024 * 1024 + 123);
const sha = crypto.createHash('sha256').update(payload).digest('hex');
const seen = [];
const server = https.createServer({ key: fs.readFileSync(path.join(fx, 'server-key.pem')), cert: fs.readFileSync(path.join(fx, 'server.pem')) }, (req, res) => {
  seen.push({ url: req.url, ua: req.headers['user-agent'], cookie: req.headers.cookie || '' });
  const base = `https://127.0.0.1:${server.address().port}`;
  if (req.url === '/api') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Set-Cookie': 'track=1' });
    return res.end(JSON.stringify({ tag_name: 'v9.9.9', html_url: base + '/releases/tag/v9.9.9', name: 'MacT-1000 9.9.9', body: 'Ä Ö Ü – Notizen', assets: [{ name: 'pkg.bin', size: payload.length, digest: 'sha256:' + sha, browser_download_url: base + '/dl/pkg.bin' }] }));
  }
  if (req.url === '/api404') { res.writeHead(404); return res.end('{}'); }
  if (req.url === '/latest') { res.writeHead(302, { Location: base + '/releases/tag/v9.9.8' }); return res.end(); }
  if (req.url === '/dl/pkg.bin') { res.writeHead(302, { Location: '/files/pkg.bin' }); return res.end(); }
  if (req.url === '/files/pkg.bin') { res.writeHead(200, { 'Content-Length': payload.length }); return res.end(payload); }
  if (req.url === '/evil') { res.writeHead(302, { Location: 'https://evil.invalid/pkg.bin' }); return res.end(); }
  if (req.url === '/slow') {
    res.writeHead(200, { 'Content-Length': payload.length });
    res.write(payload.subarray(0, 1000)); // danach Stillstand
    return;
  }
  res.writeHead(404); res.end();
});

app.whenReady().then(async () => {
  const timer = setTimeout(() => { console.error('Test timeout'); app.exit(1); }, 60000);
  try {
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const base = `https://127.0.0.1:${server.address().port}`;
    const netGet = require('../src/net-get');
    const update = require('../src/update');
    assert.equal(netGet.usesChromium(), true, 'in der App über Chromium');

    // 1) bisheriger Weg: Node https kennt die Firewall-CA nicht
    const nodeErr = await new Promise((resolve) => {
      https.get(base + '/api', (res) => { res.resume(); resolve(null); }).on('error', resolve);
    });
    assert.ok(nodeErr && /certificate|self.signed|issuer/i.test(nodeErr.code + ' ' + nodeErr.message), 'Node https lehnt ab: ' + (nodeErr && nodeErr.code));

    // 2) Chromium ohne vertraute CA: Zertifikatsfehler mit verständlicher Meldung
    //    (anderer Hostname als in 3, weil Chromium das Prüfergebnis je Host zwischenspeichert)
    const lh = base.replace('127.0.0.1', 'localhost');
    const r0 = await update.checkLatest('1.0.0', { apiUrl: lh + '/api', pageUrl: lh + '/latest', timeout: 5000 });
    assert.equal(r0.ok, false);
    assert.match(r0.error, /Zertifikatsfehler/, r0.error);

    // 3) Firewall-CA ist im System vertrauenswürdig → Prüfung, Ausweichweg und Download klappen
    netGet.netSession().setCertificateVerifyProc((req, cb) => cb(req.certificate.issuerName === 'MacT-1000 Test Firewall CA' ? 0 : -3));
    const r1 = await update.checkLatest('1.0.0', { apiUrl: base + '/api', pageUrl: base + '/latest', timeout: 5000 });
    assert.equal(r1.ok, true, r1.error);
    assert.equal(r1.latest, '9.9.9'); assert.equal(r1.source, 'api'); assert.equal(r1.newer, true);
    assert.equal(r1.notes, 'Ä Ö Ü – Notizen');
    assert.equal(r1.assets[0].digest, 'sha256:' + sha);
    const r2 = await update.checkLatest('1.0.0', { apiUrl: base + '/api404', pageUrl: base + '/latest', timeout: 5000 });
    assert.equal(r2.ok, true, r2.error); assert.equal(r2.source, 'page'); assert.equal(r2.latest, '9.9.8');
    assert.ok(seen.some(s => s.url === '/api' && s.ua === 'MacT-1000/1.0.0'), 'User-Agent kommt an: ' + JSON.stringify(seen[0]));
    assert.ok(seen.every(s => !s.cookie), 'keine Cookies');

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mact-netget-dl-'));
    const local = (u) => (u.hostname === '127.0.0.1' ? null : 'Download nur von GitHub erlaubt: ' + u.hostname);
    let total = 0, prog = 0;
    const hex = await netGet.download(base + '/dl/pkg.bin', path.join(dir, 'a.bin'), { allowUrl: local, onTotal: (t) => { total = t; }, onProgress: (b) => { prog = b; } }).promise;
    assert.equal(hex, sha); assert.equal(total, payload.length); assert.equal(prog, payload.length);
    assert.equal(fs.statSync(path.join(dir, 'a.bin')).size, payload.length);
    // Weiterleitung auf einen anderen Host wird nicht verfolgt
    await assert.rejects(netGet.download(base + '/evil', path.join(dir, 'b.bin'), { allowUrl: local }).promise, /nur von GitHub erlaubt: evil\.invalid/);
    // Stillstand → Zeitüberschreitung; Abbrechen
    await assert.rejects(netGet.download(base + '/slow', path.join(dir, 'c.bin'), { allowUrl: local, timeout: 800 }).promise, /Zeitüberschreitung beim Download/);
    const d = netGet.download(base + '/slow', path.join(dir, 'd.bin'), { allowUrl: local, timeout: 10000 });
    setTimeout(() => d.abort(), 300);
    await assert.rejects(d.promise, /abgebrochen/);

    // 4) Updater (macOS/Windows) lädt über denselben Weg
    const { Updater } = require('../src/updater-mac');
    const up = new Updater({ dir: () => dir, current: '1.0.0', allowAnyHost: false, arch: 'arm64', bundlePath: () => null });
    await assert.rejects(up.download({ url: base + '/dl/pkg.bin', size: payload.length }, path.join(dir, 'e.bin')), /nur von GitHub erlaubt: 127\.0\.0\.1/);
    const up2 = new Updater({ dir: () => dir, current: '1.0.0', allowAnyHost: true, arch: 'arm64', bundlePath: () => null });
    assert.equal(await up2.download({ url: base + '/dl/pkg.bin', size: payload.length }, path.join(dir, 'f.bin')), sha);
    assert.equal(up2.state.bytes, payload.length);

    clearTimeout(timer);
    console.log('PASS net-get TLS: Node https rejects firewall CA, Chromium uses the system trust (update check, page fallback, download, redirects, host check, timeout, cancel)');
    server.close();
    app.exit(0);
  } catch (e) {
    console.error(e);
    server.close();
    app.exit(1);
  }
});
