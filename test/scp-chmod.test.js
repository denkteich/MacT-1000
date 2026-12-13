'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { FileTransfer } = require('../src/scp');
const { ScpTransfer } = require('../src/scp-win');
const { SftpTransfer, permStr } = require('../src/sftp');

async function run() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fx-chmod-'));
  try {
    const file = path.join(dir, "- eine Datei mit ' und ü");
    const untouched = path.join(dir, 'unverändert');
    const link = path.join(dir, 'link');
    const backends = [new FileTransfer(), new ScpTransfer(), new SftpTransfer(), new ScpTransfer()];
    const shell = (_cfg, cmd) => {
      const result = spawnSync('/bin/sh', ['-c', cmd], { encoding: 'utf8' });
      if (result.error) throw result.error;
      return { code: result.status, stdout: result.stdout, stderr: result.stderr };
    };
    const sftp = {
      lstat: (p, cb) => fs.lstat(p).then(st => cb(null, st), cb),
      chmod: (p, mode, cb) => fs.chmod(p, mode).then(() => cb(null), cb)
    };
    backends[0].ensure = async () => {};
    backends[0].exec = (_cfg, script, args) => {
      const result = spawnSync('/bin/sh', ['-c', script, 'sh', ...args], { encoding: 'utf8' });
      if (result.error) throw result.error;
      return { code: result.status, stdout: result.stdout, stderr: result.stderr };
    };
    backends[1].run = shell;
    backends[2]._sftp = async () => sftp;
    backends[3].run = async () => ({ code: 1, stdout: '', stderr: 'shell not allowed' });
    backends[3]._sftp = async () => sftp;
    await fs.writeFile(file, 'original');
    await fs.writeFile(untouched, 'other');
    await fs.symlink(untouched, link);
    for (const fx of backends) {
      await fs.chmod(file, 0o600);
      await fs.chmod(untouched, 0o600);
      const mode = async p => (await fs.stat(p)).mode & 0o7777;
      assert.equal(await fx.op({}, 'chmod', [file, '755']), true);
      assert.equal(await mode(file), 0o755);
      assert.equal(await fx.op({}, 'chmod', [file, '0640']), true);
      assert.equal(await mode(file), 0o640);
      assert.equal(await fx.op({}, 'chmod', [file, '4755']), true);
      assert.equal(await mode(file), 0o4755);
      assert.equal(permStr((await fs.stat(file)).mode), '-rwsr-xr-x');
      for (const invalid of ['888', '07551', '0755\n', 'u+x', '-R', 755]) {
        await assert.rejects(fx.op({}, 'chmod', [file, invalid]), /Oktalziffern/);
      }
      await assert.rejects(fx.op({}, 'chmod', ['relative', '755']), /Dateipfad/);
      await assert.rejects(fx.op({}, 'chmod', [dir, '755']), /reguläre Dateien/);
      await assert.rejects(fx.op({}, 'chmod', [link, '755']), /reguläre Dateien/);
      assert.equal(await mode(file), 0o4755);
      assert.equal(await mode(untouched), 0o600);
      assert.equal(await fs.readFile(file, 'utf8'), 'original');
    }
    console.log('PASS chmod: local shell operations and SFTP adapter, scoped to one regular file');
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
}
run().catch(e => { console.error(e); process.exitCode = 1; });
