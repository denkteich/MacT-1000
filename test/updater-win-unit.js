'use strict';
// Test: automatisches Update der Windows-Setup-Version (Download, Prüfung, Installation per Hilfsskript, Ergebnis)
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { Updater, pickAsset } = require('../src/updater-win');

(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mact-updwin-'));
  const good = Buffer.concat([Buffer.from('MZ'), crypto.randomBytes(50000)]);
  const notExe = Buffer.from('<html>nope</html>');
  const srv = http.createServer((req, res) => {
    const body = req.url.includes('bad') ? notExe : good;
    if (req.url.startsWith('/redir')) { res.writeHead(302, { Location: '/dl/MacT-1000-1.9.10-setup.exe' }); return res.end(); }
    res.writeHead(200, { 'Content-Length': body.length }); res.end(body);
  }).listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const sha = crypto.createHash('sha256').update(good).digest('hex');
  const info = (o = {}) => ({ ok: true, latest: '1.9.10', tag: 'v1.9.10', url: base, assets: [
    { name: 'MacT-1000-1.9.10-portable.exe', size: 1, url: base + '/p' },
    { name: 'MacT-1000-1.9.10-setup.exe', size: good.length, digest: 'sha256:' + sha, url: base + '/redir', ...o }] });
  const installDir = path.join(tmp, 'inst'); fs.mkdirSync(installDir);
  const spawned = [];
  const mk = (current, extra = {}) => new Updater({ dir: path.join(tmp, 'updates'), current, allowAnyHost: true, installDir: () => installDir,
    spawn: (cmd, args, opts) => { spawned.push({ cmd, args, opts }); return { unref() {} }; }, ...extra });

  assert.strictEqual(pickAsset(info(), 'setup').name, 'MacT-1000-1.9.10-setup.exe');

  // 1. Download über Weiterleitung, Größe + SHA-256 geprüft → bereit
  const u = mk('1.9.9');
  assert.strictEqual(u.status().canInstall, true);
  assert.ok(!u.status().notifyOnly && !u.status().manual);
  let st = await u.prepare(info());
  assert.strictEqual(st.phase, 'ready', st.error);
  assert.strictEqual(st.digestChecked, true);
  assert.ok(fs.readFileSync(st.staged).equals(good));

  // 2. Installation: Hilfsskript mit stillem Installer, Neustart gewünscht
  st = u.install({ relaunch: true, pid: 4242 });
  assert.strictEqual(st.phase, 'installing');
  const a = spawned[0].args;
  assert.ok(/powershell\.exe$/i.test(spawned[0].cmd));
  assert.deepStrictEqual(a.slice(a.indexOf('-AppPid'), a.indexOf('-AppPid') + 2), ['-AppPid', '4242']);
  assert.strictEqual(a[a.indexOf('-Setup') + 1], st.staged);
  assert.strictEqual(a[a.indexOf('-Relaunch') + 1], '1');
  assert.ok(spawned[0].opts.detached);
  const ps1 = fs.readFileSync(path.join(tmp, 'updates', 'run.ps1'), 'utf8');
  assert.ok(ps1.includes("'/S', '--updated'") && ps1.includes('--force-run'));
  // beim Beenden ohne Neustart
  u.state.phase = 'ready'; u.install({ relaunch: false, pid: 1 });
  assert.strictEqual(spawned[1].args[spawned[1].args.indexOf('-Relaunch') + 1], '0');

  // 3. Nach dem Neustart mit neuer Version: Erfolg, Installer aufgeräumt
  const r = await mk('1.9.10').takeResult();
  assert.ok(r && r.ok && r.from === '1.9.9' && r.to === '1.9.10', JSON.stringify(r));
  assert.ok(!fs.existsSync(path.join(tmp, 'updates', '1.9.10')));
  assert.strictEqual(await mk('1.9.10').takeResult(), null);

  // 4. falsche Prüfsumme → Fehler, nichts bereit
  st = await mk('1.9.9').prepare(info({ digest: 'sha256:' + '0'.repeat(64) }));
  assert.strictEqual(st.phase, 'error'); assert.ok(/SHA-256/.test(st.error));
  // 5. keine EXE → Fehler
  st = await mk('1.9.9').prepare(info({ url: base + '/bad', size: notExe.length, digest: '' }));
  assert.strictEqual(st.phase, 'error'); assert.ok(/kein Windows-Installer/.test(st.error), st.error);
  // 6. Entwicklungsmodus → nicht möglich
  assert.strictEqual(mk('1.9.9', { installDir: () => null }).status().canInstall, false);

  // 7. portable EXE: weiterhin nur Download im Browser
  const opened = [];
  const p = mk('1.9.9', { manualOnly: true, openUrl: (x) => opened.push(x) });
  st = await p.prepare(info());
  assert.strictEqual(st.phase, 'opened'); assert.ok(st.notifyOnly && st.manual);
  assert.deepStrictEqual(opened, [base + '/p']);
  assert.throws(() => p.install());

  srv.close(); fs.rmSync(tmp, { recursive: true, force: true });
  console.log('PASS updater-win: setup auto-update (download, SHA-256, silent install, result), portable notice');
})().catch((e) => { console.error(e); process.exit(1); });
