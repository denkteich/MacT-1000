'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { expandHome, splitArgs } = require('./ssh-args');

function acceptedIdentity(text) {
  let candidate = null, partial = null;
  for (const line of text.split(/\r?\n/)) {
    const key = /^debug1: Server accepts key: (.+?) \S+ (SHA256:[A-Za-z0-9+/]+)(?:\s|$)/.exec(line);
    if (key) candidate = { label: key[1], fingerprint: key[2] };
    if (/^Authenticated using "publickey" with partial success/.test(line)) partial = candidate;
    const success = /^Authenticated to .+ using "([^"]+)"\.\s*$/.exec(line);
    if (success) return { identity: success[1] === 'publickey' ? candidate : partial };
  }
  return null;
}

function observeIdentity(cfg) {
  // Do not replace a log explicitly requested by the user.
  if (splitArgs(cfg.extraArgs).some(a => /^-E/.test(a))) return null;
  let dir;
  try {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mact-ssh-auth-'));
    const file = path.join(dir, 'auth.log');
    fs.closeSync(fs.openSync(file, 'wx', 0o600));
    function readLog() {
      try {
        const fd = fs.openSync(file, 'r');
        try {
          const buf = Buffer.alloc(128 * 1024);
          return buf.toString('utf8', 0, fs.readSync(fd, buf, 0, buf.length, 0));
        } finally { fs.closeSync(fd); }
      } catch (_) { return ''; }
    }
    return {
      args: ['-E', file, '-v'],
      read: () => acceptedIdentity(readLog()),
      errors: () => readLog().split(/\r?\n/).filter(line => line && !/^debug\d+:|^Authenticated to /.test(line)).slice(-16),
      close() { try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {} }
    };
  } catch (_) {
    if (dir) try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
    return null;
  }
}

function effectiveConfig(cfg, stdout) {
  const fields = new Map(), keys = [];
  for (const line of stdout.split(/\r?\n/)) {
    const m = /^(\S+)\s+(.+?)\s*$/.exec(line);
    if (!m) continue;
    if (m[1] === 'identityfile') keys.push(m[2]);
    else if (!fields.has(m[1])) fields.set(m[1], m[2]);
  }
  const username = fields.get('user') || cfg.username;
  const host = fields.get('hostname') || cfg.host;
  const port = Number(fields.get('port')) || cfg.port || 22;
  const tokens = { '%': '%', d: os.homedir(), h: host, n: cfg.host, r: username, p: port, u: os.userInfo().username };
  const expand = value => expandHome(value.replace(/^"(.*)"$/, '$1')
    .replace(/%([%dhnrpu])/g, (_, token) => String(tokens[token] ?? ''))
    .replace(/\$\{([A-Za-z_][A-Za-z_0-9]*)\}/g, (match, name) => process.env[name] ?? match));
  const agent = fields.get('identityagent');
  const jump = fields.get('proxyjump');
  return { ...cfg, host, username, port, jumpHost: jump === 'none' ? '' : (jump || cfg.jumpHost),
    keyFiles: keys.length ? keys.filter(k => k !== 'none').map(expand) : undefined,
    identitiesOnly: fields.get('identitiesonly') === 'yes',
    identityAgent: agent === 'none' ? false : (agent && agent !== 'SSH_AUTH_SOCK' ? expand(agent) : undefined) };
}

function resolveConfig(file, args, cfg) {
  return new Promise(resolve => {
    execFile(file, ['-G', ...args], { encoding: 'utf8', cwd: os.homedir(), timeout: 5000,
      windowsHide: true, maxBuffer: 1024 * 1024 }, (err, out) => resolve(err ? cfg : effectiveConfig(cfg, out)));
  });
}

module.exports = { observeIdentity, acceptedIdentity, effectiveConfig, resolveConfig };
