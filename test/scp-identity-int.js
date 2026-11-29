'use strict';
// Native OpenSSH and the Windows SCP backend against a disposable loopback SSH server.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawn } = require('node:child_process');
const { Server, utils } = require('ssh2');
const { SessionManager, buildSshArgs } = require('../src/sessions');
const { FileTransfer, commonOpts, controlPathOpt } = require('../src/scp');
const { ScpTransfer } = require('../src/scp-win');
const { acceptedIdentity } = require('../src/ssh-identity');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fx-key-'));
process.env.HOME = home;
const socket = path.join(home, 'agent.sock');
const known = path.join(home, '.ssh', 'known_hosts');
fs.mkdirSync(path.dirname(known), { recursive: true });
const opts = { stdio: 'ignore' };
function fixture(name) {
  const file = path.join(home, name);
  execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', file], opts);
  const key = utils.parseKey(fs.readFileSync(file + '.pub'));
  return { file, key, raw: key.getPublicSSH() };
}
const host = fixture('host'), a = fixture('key A'), b = fixture('key B');
const agent = spawn('ssh-agent', ['-D', '-a', socket], opts);
process.env.SSH_AUTH_SOCK = socket;
const auths = [];
const connections = new Set();
const server = new Server({ hostKeys: [fs.readFileSync(host.file)] }, client => {
  connections.add(client);
  client.on('close', () => connections.delete(client));
  client.on('error', () => {});
  let login;
  client.on('authentication', ctx => {
    if (ctx.method !== 'publickey') return ctx.reject(['publickey']);
    const key = ctx.key.data.equals(a.raw) ? a : ctx.key.data.equals(b.raw) ? b : null;
    if (!key) return ctx.reject(['publickey']);
    if (!ctx.signature) return ctx.accept();
    if (key.key.verify(ctx.blob, ctx.signature, ctx.hashAlgo) !== true) return ctx.reject(['publickey']);
    login = key === a ? 'A' : 'B';
    auths.push(login);
    ctx.accept();
  });
  client.on('ready', () => client.on('session', accept => {
    const session = accept();
    session.on('pty', accept => accept());
    session.on('shell', accept => accept().write(`READY-${login}\r\n`));
    session.on('exec', (accept, _reject, { command }) => {
      const ch = accept();
      if (command.includes('@@MACT@@')) ch.write(`/${login}\n@@MACT@@\n`);
      ch.exit(0); ch.end();
    });
  }));
});
const noPrompt = async (q) => { throw new Error(`Unexpected authentication prompt: ${q.text}`); };
const native = new FileTransfer(noPrompt, () => {});
const windows = new ScpTransfer(noPrompt, () => {});
const output = {};
const sessions = new SessionManager((channel, p) => { if (channel === 'session:data') output[p.id] = (output[p.id] || '') + p.data; }, { trackSshIdentity: true });
async function until(fn) {
  for (let i = 0; i < 120; i++) {
    if (fn()) return;
    await new Promise(r => setTimeout(r, 40));
  }
  throw new Error('Timed out: ' + JSON.stringify(output));
}
async function test() {
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  await until(() => fs.existsSync(socket));
  execFileSync('ssh-add', [b.file, a.file], opts);
  const port = server.address().port;
  fs.writeFileSync(known, `[127.0.0.1]:${port} ${fs.readFileSync(host.file + '.pub', 'utf8')}`);
  const config = path.join(home, 'isolated ssh config');
  fs.writeFileSync(config, `Host *\n  UserKnownHostsFile "${known}"\n  StrictHostKeyChecking yes\n  IdentitiesOnly yes\nHost test-alias\n  HostName 127.0.0.1\n  Port ${port}\n  User tester\n  IdentityFile "${a.file}"\n`);
  const target = { type: 'ssh', host: '127.0.0.1', port, username: 'tester', extraArgs: `-F "${config}"` };
  const ca = { ...target, identityFile: a.file }, cb = { ...target, extraArgs: `-F "${config}" -C -i "${b.file}"` };
  assert.notDeepEqual(controlPathOpt(ca), controlPathOpt(cb));
  assert.ok(buildSshArgs(cb).includes(controlPathOpt(cb)[1]));
  assert.ok(commonOpts(cb).includes(b.file));
  assert.equal(acceptedIdentity('debug1: Server accepts key: path ED25519 SHA256:abc\nAuthenticated to host ([127.0.0.1]:22) using "password".\n').identity, null);

  assert.equal(sessions.open('a', ca).ok, true);
  await until(() => output.a?.includes('READY-A'));
  assert.equal(sessions.open('b', cb).ok, true);
  await until(() => output.b?.includes('READY-B'));
  assert.deepEqual(auths, ['A', 'B']);
  assert.equal((await native.list(ca, '')).cwd, '/A');
  assert.equal((await native.list(cb, '')).cwd, '/B');
  assert.deepEqual(auths, ['A', 'B'], 'Both native listings reused the correct authenticated terminal connection');

  const alias = { type: 'ssh', host: 'test-alias', shareConnection: false, extraArgs: `-F "${config}"` };
  assert.equal(sessions.open('alias', alias).ok, true);
  await until(() => output.alias?.includes('READY-A'));
  const effective = await sessions.fileTransferConfig('alias', alias);
  assert.equal(effective.host, '127.0.0.1');
  assert.equal(effective.keyFiles[0], a.file);
  assert.ok(effective.acceptedIdentity?.fingerprint);
  assert.equal((await windows.list(effective, '')).cwd, '/A');
  assert.deepEqual(auths, ['A', 'B', 'A', 'A'], 'Independent connection used A despite B being first in agent');

  const other = await sessions.fileTransferConfig('b', cb);
  assert.notEqual(other.acceptedIdentity.fingerprint, effective.acceptedIdentity.fingerprint);
  assert.equal((await windows.list(other, '')).cwd, '/B');
  assert.equal((await windows.list({ ...effective, identityFile: undefined, keyFiles: [] }, '')).cwd, '/A');
  const unavailable = new ScpTransfer(noPrompt, () => {});
  try {
    await assert.rejects(unavailable.list({ ...effective, keyFiles: [b.file], identityAgent: false }, ''), /SSH-Schlüssel der Sitzung/);
  } finally { unavailable.closeAll(); }
  assert.deepEqual(auths, ['A', 'B', 'A', 'A', 'B', 'A']);
  console.log('PASS: isolated OpenSSH sockets, configured and agent-backed identity, resolved alias, no silent key fallback');
}
test().catch(e => { console.error(e); process.exitCode = 1; }).finally(async () => {
  windows.closeAll();
  native.closeAll();
  sessions.killAll();
  for (const c of connections) c.end();
  server.close();
  agent.kill();
  await new Promise(r => setTimeout(r, 200));
  fs.rmSync(home, { recursive: true, force: true });
});
