'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { FileTransfer } = require('../src/scp');
const { ScpTransfer } = require('../src/scp-win');
const { SftpTransfer } = require('../src/sftp');

async function run() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fx-chown-'));
  try {
    const file = path.join(dir, "- test's file");
    const link = path.join(dir, 'link');
    await fs.writeFile(file, 'original');
    await fs.symlink(file, link);
    const { uid, gid } = await fs.stat(file);
    const shell = new FileTransfer();
    const windows = new ScpTransfer();
    const sftp = new SftpTransfer();
    const fallback = new ScpTransfer();
    const runShell = args => {
      const { status, error, stdout, stderr } = spawnSync('/bin/sh', args, { encoding: 'utf8' });
      if (error) throw error;
      return { code: status, stdout, stderr };
    };
    const channel = {
      lstat: (p, cb) => fs.lstat(p).then(st => cb(null, st), cb),
      chown: (p, u, g, cb) => fs.chown(p, u, g).then(() => cb(null), cb)
    };
    shell.exec = (_cfg, script, args) => runShell(['-c', script, 'sh', ...args]);
    windows.run = (_cfg, cmd) => runShell(['-c', cmd]);
    sftp._sftp = fallback._sftp = async () => channel;
    fallback.run = async () => ({ code: 1, stdout: '', stderr: 'shell not allowed' });
    for (const fx of [shell, windows, sftp, fallback]) {
      for (const changes of [[String(uid), ''], ['', String(gid)], [String(uid), String(gid)]]) {
        assert.equal(await fx.op({}, 'chown', [file, ...changes]), true);
      }
      for (const fields of [['', ''], ['-R', ''], ['user:group', ''], ['', '2; test'], ['', '4294967295']]) {
        await assert.rejects(fx.op({}, 'chown', [file, ...fields]), /gültigen Namen/);
      }
      await assert.rejects(fx.op({}, 'chown', [link, '', String(gid)]), /reguläre Dateien/);
      await assert.rejects(fx.op({}, 'chown', [dir, '', String(gid)]), /reguläre Dateien/);
      assert.equal((await fs.stat(file)).uid, uid);
      assert.equal((await fs.stat(file)).gid, gid);
      assert.equal(await fs.readFile(file, 'utf8'), 'original');
    }
    const username = os.userInfo().username;
    for (const fx of [shell, windows]) assert.equal(await fx.op({}, 'chown', [file, username, '']), true);
    for (const fx of [sftp, fallback]) await assert.rejects(fx.op({}, 'chown', [file, username, '']), /UID und GID als Zahlen/);
    const updates = [];
    sftp._sftp = async () => ({ ...channel, chown: (p, u, g, cb) => { updates.push([p, u, g]); cb(); } });
    await sftp.op({}, 'chown', [file, '', '12345']);
    await sftp.op({}, 'chown', [file, '12346', '']);
    assert.deepEqual(updates, [[file, uid, 12345], [file, 12346, gid]]);
    channel.chown = (_p, _u, _g, cb) => cb({ code: 3 });
    await assert.rejects(fallback.op({}, 'chown', [file, '12346', '']), /Berechtigung|Zugriff/);
    console.log('PASS chown: shell, SCP, SFTP, fallback, independent owner/group, errors and regular files only');
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
}
run().catch(e => { console.error(e); process.exitCode = 1; });
