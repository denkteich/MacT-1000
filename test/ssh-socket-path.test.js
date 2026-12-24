'use strict';
/* Unit: Pfad der SSH-Sockets bei langen Benutzernamen (ab 1.9.22)
 * Aufruf: node test/ssh-socket-path.test.js */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
if (process.platform === 'win32') { console.log('SKIP ssh socket path: nur macOS/Linux'); process.exit(0); }
const { controlPathOpt } = require('../src/scp');

const cfgs = [{ host: 'h' }, { host: 'h', identityFile: '~/k' }, { host: 'h', jumpHost: 'j' }];
const real = { homedir: os.homedir, mkdirSync: fs.mkdirSync, chmodSync: fs.chmodSync, lstatSync: fs.lstatSync };
const made = [];
const dirs = (home) => { os.homedir = () => home; return cfgs.map(c => controlPathOpt(c)[1].slice('ControlPath='.length)); };
const longest = (p) => p.replace('%C', 'c'.repeat(40)).length + 17; // ssh hängt beim Anlegen „.“ + 16 Zeichen an
const shortDir = `/tmp/mact1000-${process.getuid()}`;
let privateDir;
try {
  // /Users/… gibt es im Test nicht: Anlegen nur unter /tmp wirklich ausführen
  fs.mkdirSync = (d, o) => { made.push(d); return d.startsWith('/tmp/') ? real.mkdirSync(d, o) : undefined; };
  fs.chmodSync = (d, m) => (d.startsWith('/tmp/') ? real.chmodSync(d, m) : undefined);
  for (const n of [1, 12]) for (const p of dirs('/Users/' + 'u'.repeat(n))) {
    assert.ok(p.startsWith('/Users/' + 'u'.repeat(n) + '/.mact1000/cm/'), 'kurzer Name: Ordner wie bisher');
    assert.ok(longest(p) <= 103, p);
  }
  for (const home of ['/Users/' + 'u'.repeat(13), '/Users/' + 'u'.repeat(60), '/Users/' + 'ü'.repeat(7)]) for (const p of dirs(home)) {
    assert.equal(path.dirname(p), shortDir);
    assert.ok(longest(p) <= 103, p);
  }
  assert.equal(real.lstatSync(shortDir).mode & 0o777, 0o700, 'nur für den Benutzer zugänglich');
  // Ordner gehört jemand anderem oder ist ein Link → eigener zufälliger Ordner
  for (const fake of [{ isDirectory: () => true, uid: process.getuid() + 1 }, { isDirectory: () => false, uid: process.getuid() }]) {
    fs.lstatSync = (p, ...a) => (p === shortDir ? fake : real.lstatSync(p, ...a));
    const ps = dirs('/Users/' + 'u'.repeat(30));
    privateDir = path.dirname(ps[0]);
    assert.match(privateDir, /^\/tmp\/mact-\w{6}$/);
    assert.equal(new Set(ps.map(path.dirname)).size, 1, 'Terminal und Datei-Browser nutzen denselben Ordner');
    assert.equal(real.lstatSync(privateDir).mode & 0o777, 0o700);
  }
} finally {
  Object.assign(fs, { mkdirSync: real.mkdirSync, chmodSync: real.chmodSync, lstatSync: real.lstatSync }); os.homedir = real.homedir;
  if (privateDir) fs.rmdirSync(privateDir);
}
console.log('PASS ssh socket path: short names unchanged, long names under /tmp, foreign folder refused');
