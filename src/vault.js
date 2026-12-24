'use strict';
/**
 * Masterpasswort: verschlüsselt alle lokal gespeicherten Passwörter.
 * Ein zufälliger Datenschlüssel (AES-256) verschlüsselt die einzelnen Werte. Er selbst liegt nur verschlüsselt in
 * master.json, mit einem per scrypt aus dem Masterpasswort abgeleiteten Schlüssel. Beim Ändern des Masterpassworts
 * wird deshalb nur master.json neu geschrieben. Entsperrt = Datenschlüssel im Arbeitsspeicher.
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const FILE = 'master.json';
const PREFIX = 'mp1:';
const MIN_LENGTH = 8;
const SCRYPT = { N: 1 << 16, r: 8, p: 1 };
const MAXMEM = 256 * 1024 * 1024;

function gcmSeal(key, data) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([c.update(data), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), body]).toString('base64');
}
function gcmOpen(key, b64) {
  const b = Buffer.from(b64, 'base64');
  const d = crypto.createDecipheriv('aes-256-gcm', key, b.subarray(0, 12), { authTagLength: 16 });
  d.setAuthTag(b.subarray(12, 28));
  return Buffer.concat([d.update(b.subarray(28)), d.final()]);
}
const derive = (pw, salt, o) => new Promise((res, rej) => crypto.scrypt(String(pw).normalize('NFC'), salt, 32,
  { N: o.N, r: o.r, p: o.p, maxmem: MAXMEM }, (e, k) => (e ? rej(e) : res(k))));

class Vault {
  constructor(dir) { this.dir = dir; this.key = null; }
  get file() { return path.join(this.dir(), FILE); }
  get configured() { return !!this.key || fs.existsSync(this.file); }
  get unlocked() { return !!this.key; }
  get locked() { return !this.key && this.configured; }

  async _write(password, key) {
    if (String(password || '').length < MIN_LENGTH) throw new Error(`Das Masterpasswort muss mindestens ${MIN_LENGTH} Zeichen haben.`);
    const salt = crypto.randomBytes(16);
    const kek = await derive(password, salt, SCRYPT);
    const out = { format: 'mact1000-master', version: 1, kdf: 'scrypt', ...SCRYPT, salt: salt.toString('base64'), key: gcmSeal(kek, key) };
    const tmp = this.file + '.tmp';
    const fd = fs.openSync(tmp, 'w', 0o600);
    try { fs.writeFileSync(fd, JSON.stringify(out, null, 2)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, this.file);
  }
  /** Datenschlüssel lesen; null = falsches Masterpasswort */
  async _read(password) {
    let d;
    try { d = JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch (_) { d = null; }
    if (!d || d.kdf !== 'scrypt' || !d.salt || !d.key) throw new Error('Die Datei master.json ist beschädigt.');
    const kek = await derive(password, Buffer.from(d.salt, 'base64'), d);
    try { return gcmOpen(kek, d.key); } catch (_) { return null; }
  }
  async setup(password) {
    if (this.configured) throw new Error('Es ist bereits ein Masterpasswort festgelegt.');
    const key = crypto.randomBytes(32);
    await this._write(password, key);
    this.key = key;
  }
  async unlock(password) {
    const key = await this._read(password);
    if (!key) return false;
    this.key = key;
    return true;
  }
  async change(oldPassword, newPassword) {
    const key = await this._read(oldPassword);
    if (!key) return false;
    await this._write(newPassword, key);
    this.key = key;
    return true;
  }
  lock() { this.key = null; }
  remove() { this.key = null; fs.rmSync(this.file, { force: true }); }

  seal(str) {
    if (!this.key) throw new Error('MASTER_LOCKED');
    return PREFIX + gcmSeal(this.key, Buffer.from(String(str), 'utf8'));
  }
  open(value) {
    if (!this.key) throw new Error('MASTER_LOCKED');
    return gcmOpen(this.key, value.slice(PREFIX.length)).toString('utf8');
  }
}
const isSealed = (v) => typeof v === 'string' && v.startsWith(PREFIX);

module.exports = { Vault, isSealed, MIN_LENGTH, FILE };
