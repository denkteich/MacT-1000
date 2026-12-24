'use strict';
/**
 * Generator für SSH-Schlüsselpaare (Ed25519, RSA, ECDSA) im OpenSSH-Format, optional mit Passphrase.
 * Erzeugt mit der Kryptobibliothek von Electron, deshalb auch ohne installiertes ssh-keygen (Windows).
 * Die Passphrase wird nirgends gespeichert. Vorhandene Dateien werden nie überschrieben.
 */
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { promisify } = require('util');
const { execFile } = require('child_process');
const { pbkdf } = require('bcrypt-pbkdf');
const { expandHome } = require('./ssh-args');

const generate = promisify(crypto.generateKeyPair);
const MIN_PASSPHRASE = 5; // wie ssh-keygen
const KDF_ROUNDS = 24;    // Vorgabe von OpenSSH
const TYPES = {
  'ed25519': { file: 'id_ed25519', gen: ['ed25519', {}] },
  'rsa-4096': { file: 'id_rsa', gen: ['rsa', { modulusLength: 4096 }] },
  'rsa-3072': { file: 'id_rsa', gen: ['rsa', { modulusLength: 3072 }] },
  'rsa-2048': { file: 'id_rsa', gen: ['rsa', { modulusLength: 2048 }] },
  'ecdsa-256': { file: 'id_ecdsa', gen: ['ec', { namedCurve: 'P-256' }], curve: 'nistp256' },
  'ecdsa-384': { file: 'id_ecdsa', gen: ['ec', { namedCurve: 'P-384' }], curve: 'nistp384' },
  'ecdsa-521': { file: 'id_ecdsa', gen: ['ec', { namedCurve: 'P-521' }], curve: 'nistp521' }
};

// ---------- OpenSSH-Format (PROTOCOL.key) ----------
const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
const str = (v) => { const b = Buffer.isBuffer(v) ? v : Buffer.from(v, 'utf8'); return Buffer.concat([u32(b.length), b]); };
function mpint(b) {
  let i = 0;
  while (i < b.length && b[i] === 0) i++;
  b = b.subarray(i);
  return str(b.length && b[0] & 0x80 ? Buffer.concat([Buffer.from([0]), b]) : b);
}

/** Öffentlicher Teil und Felder des privaten Teils */
function encodeKey(privateKey, curve) {
  const jwk = privateKey.export({ format: 'jwk' });
  const f = (name) => Buffer.from(jwk[name], 'base64url');
  if (jwk.kty === 'OKP') {
    const pub = f('x');
    return { type: 'ssh-ed25519', pub: [str(pub)], priv: [str(pub), str(Buffer.concat([f('d'), pub]))] };
  }
  if (jwk.kty === 'RSA') {
    return { type: 'ssh-rsa', pub: [mpint(f('e')), mpint(f('n'))], priv: ['n', 'e', 'd', 'qi', 'p', 'q'].map(k => mpint(f(k))) };
  }
  const point = [str(curve), str(Buffer.concat([Buffer.from([4]), f('x'), f('y')]))];
  return { type: 'ecdsa-sha2-' + curve, pub: point, priv: [...point, mpint(f('d'))] };
}

function encodePrivate(key, pubBlob, comment, passphrase) {
  const block = passphrase ? 16 : 8;
  const check = crypto.randomBytes(4);
  let body = Buffer.concat([check, check, str(key.type), ...key.priv, str(comment)]);
  const pad = (block - (body.length % block)) % block;
  body = Buffer.concat([body, Buffer.from(Array.from({ length: pad }, (_, i) => i + 1))]);
  let kdfOptions = Buffer.alloc(0);
  if (passphrase) {
    const pass = Buffer.from(passphrase, 'utf8'), salt = crypto.randomBytes(16), derived = Buffer.alloc(48);
    if (pbkdf(pass, pass.length, salt, salt.length, derived, derived.length, KDF_ROUNDS) !== 0) throw new Error('bcrypt_pbkdf');
    const c = crypto.createCipheriv('aes-256-ctr', derived.subarray(0, 32), derived.subarray(32));
    body = Buffer.concat([c.update(body), c.final()]);
    kdfOptions = Buffer.concat([str(salt), u32(KDF_ROUNDS)]);
  }
  const all = Buffer.concat([Buffer.from('openssh-key-v1\0'), str(passphrase ? 'aes256-ctr' : 'none'), str(passphrase ? 'bcrypt' : 'none'),
    str(kdfOptions), u32(1), str(pubBlob), str(body)]);
  return '-----BEGIN OPENSSH PRIVATE KEY-----\n' + all.toString('base64').match(/.{1,70}/g).join('\n') + '\n-----END OPENSSH PRIVATE KEY-----\n';
}

/** Schlüsselpaar im Arbeitsspeicher: { privateKey, publicKey (eine Zeile), fingerprint } */
async function generateKeyPair({ type = 'ed25519', comment = '', passphrase = '' } = {}) {
  const t = Object.hasOwn(TYPES, type) ? TYPES[type] : null;
  if (!t) throw new Error('Unbekannter Schlüsseltyp.');
  if (passphrase && passphrase.length < MIN_PASSPHRASE) throw new Error(`Die Passphrase muss mindestens ${MIN_PASSPHRASE} Zeichen haben.`);
  comment = String(comment).replace(/[\x00-\x1f\x7f]+/g, ' ').trim();
  const { privateKey } = await generate(...t.gen);
  const key = encodeKey(privateKey, t.curve);
  const blob = Buffer.concat([str(key.type), ...key.pub]);
  return {
    privateKey: encodePrivate(key, blob, comment, passphrase),
    publicKey: `${key.type} ${blob.toString('base64')}${comment ? ' ' + comment : ''}`,
    fingerprint: 'SHA256:' + crypto.createHash('sha256').update(blob).digest('base64').replace(/=+$/, '')
  };
}

// ---------- Dateien ----------
const taken = (file) => [file, file + '.pub'].some(f => { try { fs.lstatSync(f); return true; } catch (_) { return false; } });

/** Vorschlag für Speicherort (erster freier Name in ~/.ssh) und Kommentar */
function suggest(type) {
  const base = '~/.ssh/' + (Object.hasOwn(TYPES, type) ? TYPES[type] : TYPES.ed25519).file;
  let file = base;
  for (let i = 2; taken(path.normalize(expandHome(file))); i++) file = `${base}_${i}`;
  return { file, comment: `${os.userInfo().username}@${os.hostname()}` };
}

/** Windows: nur der Benutzer, SYSTEM und Administratoren dürfen den Schlüssel lesen, sonst lehnt OpenSSH ihn ab */
function restrictWindows(file) {
  const user = (process.env.USERDOMAIN ? process.env.USERDOMAIN + '\\' : '') + os.userInfo().username;
  return new Promise((resolve) => execFile(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'icacls.exe'),
    [file, '/inheritance:r', '/grant:r', `${user}:F`, '*S-1-5-18:F', '*S-1-5-32-544:F'],
    { windowsHide: true, timeout: 10000 }, (err) => resolve(!err)));
}

/** Schlüsselpaar erzeugen und als file / file.pub speichern */
async function createKeyFiles({ file, ...opts } = {}) {
  const input = String(file || '').trim();
  const target = path.normalize(expandHome(input));
  if (!input || !path.isAbsolute(target) || /[\\/]$/.test(input)) throw new Error('Bitte einen vollständigen Dateinamen angeben, z. B. ~/.ssh/id_ed25519.');
  if (/\.pub$/i.test(target)) throw new Error('Bitte den Namen des privaten Schlüssels ohne „.pub“ angeben.');
  const pubFile = target + '.pub';
  if (taken(target)) throw new Error('Unter diesem Namen gibt es bereits einen Schlüssel. Bitte einen anderen Namen wählen.');
  const key = await generateKeyPair(opts);
  const created = [];
  let secure = true;
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
    fs.closeSync(fs.openSync(target, 'wx', 0o600));
    created.push(target);
    // erst die Rechte einschränken, dann den Schlüssel hineinschreiben
    if (process.platform === 'win32') secure = await restrictWindows(target);
    else secure = (fs.statSync(target).mode & 0o077) === 0;
    fs.writeFileSync(target, key.privateKey);
    fs.writeFileSync(pubFile, key.publicKey + '\n', { flag: 'wx', mode: 0o644 });
  } catch (e) {
    for (const f of created) try { fs.unlinkSync(f); } catch (_) {}
    if (e.code === 'EEXIST') throw new Error('Unter diesem Namen gibt es bereits einen Schlüssel. Bitte einen anderen Namen wählen.');
    throw new Error('Der Schlüssel konnte nicht gespeichert werden: ' + e.message);
  }
  return { file: input, path: target, publicKey: key.publicKey, fingerprint: key.fingerprint, encrypted: !!opts.passphrase, secure };
}

module.exports = { generateKeyPair, createKeyFiles, suggest, TYPES, MIN_PASSPHRASE };
