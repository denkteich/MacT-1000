'use strict';
/* Unit: SSH-Schlüsselpaare erzeugen; Gegenprobe mit ssh2 und, falls vorhanden, mit ssh-keygen.
 * Aufruf: node test/ssh-keygen-unit.js */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { utils } = require('ssh2');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mact-keygen-'));
process.env.HOME = process.env.USERPROFILE = home;
const K = require('../src/ssh-keygen');
const hasTool = !spawnSync('ssh-keygen', ['-?']).error;
const tool = (...a) => { const r = spawnSync('ssh-keygen', a, { encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
const bad = (o, rx) => assert.rejects(K.createKeyFiles(o), rx);

(async () => {
  try {
    for (const type of Object.keys(K.TYPES)) {
      for (const passphrase of ['', 'geheim äöü 123']) {
        const file = path.join(home, 'keys', `${type}${passphrase ? '-pw' : ''}`);
        const r = await K.createKeyFiles({ type, file, comment: 'harald@mac\nzeile 2', passphrase });
        const raw = fs.readFileSync(file, 'utf8'), pubLine = fs.readFileSync(file + '.pub', 'utf8');
        assert.equal(pubLine, r.publicKey + '\n');
        assert.match(pubLine, / harald@mac zeile 2\n$/, 'Kommentar bleibt einzeilig');
        if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
        // ssh2: lesen, signieren, prüfen
        if (passphrase) { assert.ok(utils.parseKey(raw) instanceof Error); assert.ok(utils.parseKey(raw, 'falsch') instanceof Error); }
        const priv = utils.parseKey(raw, passphrase || undefined), pub = utils.parseKey(pubLine);
        assert.ok(!(priv instanceof Error), String(priv));
        const data = Buffer.from('test');
        assert.equal(pub.verify(data, priv.sign(data)), true, type);
        assert.ok(priv.getPublicSSH().equals(pub.getPublicSSH()));
        if (hasTool) {
          assert.equal(tool('-y', '-P', passphrase, '-f', file).split(' ').slice(0, 2).join(' '), r.publicKey.split(' ').slice(0, 2).join(' '));
          const [bits, fp] = tool('-l', '-f', file + '.pub').split(' ');
          assert.equal(fp, r.fingerprint);
          assert.equal(bits, type === 'ed25519' ? '256' : type.split('-')[1]);
          if (passphrase) assert.notEqual(spawnSync('ssh-keygen', ['-y', '-P', 'falsch', '-f', file]).status, 0);
        }
      }
    }
    // führende Nullbytes in Schlüsselwerten (etwa jeder 256. Schlüssel)
    for (const [type, n] of [['ed25519', 1500], ['ecdsa-256', 300], ['ecdsa-521', 40]]) {
      for (let i = 0; i < n; i++) {
        const r = await K.generateKeyPair({ type });
        const priv = utils.parseKey(r.privateKey), pub = utils.parseKey(r.publicKey), data = Buffer.from('x');
        assert.ok(!(priv instanceof Error) && !(pub instanceof Error) && pub.verify(data, priv.sign(data)) === true, `${type} ${i}`);
      }
    }
    // Vorschlag, ~ und Schutz vorhandener Dateien
    assert.equal(K.suggest('ed25519').file, '~/.ssh/id_ed25519');
    const r = await K.createKeyFiles({ type: 'ed25519', file: '~/.ssh/id_ed25519' });
    assert.equal(r.file, '~/.ssh/id_ed25519'); assert.equal(r.path, path.join(home, '.ssh', 'id_ed25519')); assert.equal(r.encrypted, false);
    if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(home, '.ssh')).mode & 0o777, 0o700);
    assert.equal(K.suggest('ed25519').file, '~/.ssh/id_ed25519_2');
    assert.equal(K.suggest('rsa-4096').file, '~/.ssh/id_rsa');
    const before = fs.readFileSync(r.path, 'utf8');
    await bad({ file: r.path }, /bereits/);
    assert.equal(fs.readFileSync(r.path, 'utf8'), before);
    const lone = path.join(home, 'nur-pub'); fs.writeFileSync(lone + '.pub', 'alt');
    await bad({ file: lone }, /bereits/);
    assert.equal(fs.readFileSync(lone + '.pub', 'utf8'), 'alt'); assert.ok(!fs.existsSync(lone));
    // ungültige Eingaben legen nichts an
    await bad({ file: '' }, /vollständigen/); await bad({ file: 'id_x' }, /vollständigen/); await bad({ file: home + '/' }, /vollständigen/);
    await bad({ file: path.join(home, 'a.pub') }, /\.pub/);
    await bad({ file: path.join(home, 'a'), passphrase: '1234' }, /mindestens 5/);
    await bad({ file: path.join(home, 'a'), type: '__proto__' }, /Unbekannt/);
    assert.ok(!fs.existsSync(path.join(home, 'a')));
    console.log('ssh-keygen-unit: OK' + (hasTool ? '' : ' (ohne ssh-keygen)'));
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
})().catch(e => { console.error(e); process.exit(1); });
