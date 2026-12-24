'use strict';
/* Unit: alle Passwörter in der Netzwerk-Konfiguration (ab 1.9.20)
 * Zwei „Rechner“ (je eigener Datenordner, eigener Schlüsselbund) teilen einen Netzordner:
 * - Session-Passwörter, Standard-Passwörter der Ordner und Passwörter für Makros stehen mit der Team-Passphrase
 *   verschlüsselt in der Datei und sind auf dem anderen Rechner verfügbar (auch in dessen lokaler Kopie)
 * - Änderungen und Löschungen gehen in beide Richtungen; gleichzeitige Änderungen werden zusammengeführt
 * - ohne Team-Passphrase / mit falscher Passphrase bleibt alles lokal
 * - entfernt eine ältere Version die neuen Einträge, werden sie aus den lokalen Kopien wieder hochgeladen
 * Aufruf: node test/shared-passwords-unit.js */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const Module = require('node:module');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mact-sharedpw-'));
const share = path.join(root, 'share');
fs.mkdirSync(share);
const SRC = path.join(__dirname, '..', 'src');
const storePath = require.resolve(path.join(SRC, 'store.js'));
const { decryptSecrets } = require(path.join(SRC, 'config-io.js'));
const { FILE } = require(path.join(SRC, 'shared.js'));

/** eigener „Rechner“: Datenordner + Schlüsselbund (AES-Schlüssel) → frische store.js-Instanz */
function machine(name) {
  const ud = path.join(root, name);
  fs.mkdirSync(ud, { recursive: true });
  const key = crypto.randomBytes(32);
  const electron = {
    app: { getPath: () => ud, getVersion: () => '0.0.0' },
    safeStorage: {
      isEncryptionAvailable: () => true,
      encryptString: (v) => { const iv = crypto.randomBytes(12); const c = crypto.createCipheriv('aes-256-gcm', key, iv); const b = Buffer.concat([c.update(v, 'utf8'), c.final()]); return Buffer.concat([iv, c.getAuthTag(), b]); },
      decryptString: (d) => { const x = crypto.createDecipheriv('aes-256-gcm', key, d.subarray(0, 12)); x.setAuthTag(d.subarray(12, 28)); return Buffer.concat([x.update(d.subarray(28)), x.final()]).toString('utf8'); }
    }
  };
  const origLoad = Module._load;
  Module._load = function (req, parent, isMain) { return req === 'electron' ? electron : origLoad.apply(this, arguments); };
  delete require.cache[storePath];
  let store;
  try { store = require(storePath); } finally { Module._load = origLoad; }
  delete require.cache[storePath];
  store.initShared(() => {}, '9.9.9');
  return { store, ud, read: (f) => { try { return JSON.parse(fs.readFileSync(path.join(ud, f), 'utf8')); } catch (_) { return null; } } };
}
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const fileText = () => fs.readFileSync(path.join(share, FILE), 'utf8');
const fileSecrets = (pass) => decryptSecrets(JSON.parse(fileText()).secrets, pass);
const TEAM = 'Team-Passphrase-123';
const sync = async (m) => { await m.store.sharedSyncNow(); await sleep(700); }; // Abgleich + verzögertes Hochladen

(async () => {
  // ---------- Rechner A: lokale Konfiguration mit allen Arten von Passwörtern ----------
  const A = machine('A');
  await A.store.masterSetup('Master-Test-1');
  await A.store.saveSessions([
    { id: 's1', name: 'fw1', type: 'ssh', host: '10.0.0.1', folder: 'Lab', password: 'pw-fw1' },
    { id: 's2', name: 'sw1', type: 'telnet', host: '10.0.0.2', folder: 'Lab/Switches' },
    { id: 's3', name: 'con', type: 'serial', folder: 'Lab' }
  ]);
  await A.store.saveSettings({ ...A.store.getSettings(), sessionFolders: ['Lab', 'Lab/Switches', 'Privat'] });
  await A.store.saveFolderPasswords({ Lab: 'pw-lab', Privat: 'pw-privat', Weg: 'pw-alt' });
  await A.store.saveSessionPasswords({ s1: [{ name: 'Enable', password: 'en-fw1' }], s3: [{ name: 'Passwort', password: 'con-pw' }] });

  // ---------- ohne Team-Passphrase: nichts davon im Netzordner ----------
  await A.store.sharedEnable({ dir: share, mode: 'upload', teamPass: '' });
  let d = JSON.parse(fileText());
  assert.equal(d.secrets, undefined, 'ohne Team-Passphrase keine Passwörter in der Datei');
  for (const p of ['pw-fw1', 'pw-lab', 'en-fw1', 'con-pw']) assert.ok(!fileText().includes(p));
  assert.equal(A.store.getFolderPasswords().Lab, 'pw-lab', 'lokal weiter verfügbar');

  // ---------- Team-Passphrase setzen: alle Passwörter verschlüsselt in die Datei ----------
  await A.store.sharedUpdate({ teamPass: TEAM });
  await sleep(100);
  for (const p of ['pw-fw1', 'pw-lab', 'pw-privat', 'en-fw1', 'con-pw', 'Enable']) assert.ok(!fileText().includes(p), 'kein Klartext: ' + p);
  let sec = fileSecrets(TEAM);
  assert.equal(sec.s1, 'pw-fw1');
  assert.equal(sec['folder:Lab'], 'pw-lab');
  assert.equal(sec['folder:Privat'], 'pw-privat');
  assert.equal(sec['folder:Weg'], undefined, 'Ordner, die es in der Konfiguration nicht gibt, bleiben lokal');
  assert.deepEqual(sec['sessionpw:s1'], [{ name: 'Enable', password: 'en-fw1' }]);
  assert.deepEqual(sec['sessionpw:s3'], [{ name: 'Passwort', password: 'con-pw' }]);
  assert.throws(() => decryptSecrets(JSON.parse(fileText()).secrets, 'falsch-falsch'), 'falsche Passphrase entschlüsselt nicht');

  // ---------- Rechner B: Datei übernehmen → alles verfügbar, auch in der lokalen Kopie ----------
  const B = machine('B');
  await B.store.masterSetup('Master-Test-1');
  await B.store.sharedEnable({ dir: share, mode: 'use', teamPass: TEAM });
  assert.equal(B.store.getSessions().find(s => s.id === 's1').password, 'pw-fw1');
  assert.deepEqual(B.store.getFolderPasswords(), { Lab: 'pw-lab', Privat: 'pw-privat' });
  assert.deepEqual(B.store.getSessionPasswords(), { s1: [{ name: 'Enable', password: 'en-fw1' }], s3: [{ name: 'Passwort', password: 'con-pw' }] });
  assert.ok(String(B.read('folder-passwords.json').Lab).startsWith('mp1:'), 'lokale Kopie mit eigenem Masterpasswort verschlüsselt');
  assert.ok(B.read('session-passwords.json').s1[0].value.startsWith('mp1:'));
  assert.ok(!JSON.stringify(B.read('session-passwords.json')).includes('en-fw1'));
  assert.ok(B.read('passwords.json').s1.passwordEnc, 'Session-Passwort lokal verschlüsselt');

  // ---------- B ändert, A übernimmt ----------
  B.store.getSessionPasswords({ trackView: true });
  await B.store.saveSessionPasswords({ s1: [{ name: 'Enable', password: 'en-NEU' }, { name: 'Root', password: 'root-pw' }], s3: [{ name: 'Passwort', password: 'con-pw' }] }, { fromView: true });
  B.store.getFolderPasswords({ trackView: true });
  await B.store.saveFolderPasswords({ Lab: 'pw-lab-2', Privat: 'pw-privat', 'Lab/Switches': 'pw-sw' }, { fromView: true });
  await sync(A);
  assert.deepEqual(A.store.getSessionPasswords().s1, [{ name: 'Enable', password: 'en-NEU' }, { name: 'Root', password: 'root-pw' }]);
  assert.equal(A.store.getFolderPasswords().Lab, 'pw-lab-2');
  assert.equal(A.store.getFolderPasswords()['Lab/Switches'], 'pw-sw');
  assert.ok(A.read('folder-passwords.json')['Lab/Switches'], 'A: lokale Kopie nachgeführt');

  // ---------- gleichzeitig: A ändert s3, B ändert s1 (beide vom selben Stand aus) ----------
  A.store.getSessionPasswords({ trackView: true });
  await sync(B);
  B.store.getSessionPasswords({ trackView: true });
  const viewA = A.store.getSessionPasswords(); const viewB = B.store.getSessionPasswords();
  await A.store.saveSessionPasswords({ ...viewA, s3: [{ name: 'Passwort', password: 'con-A' }] }, { fromView: true });
  await B.store.saveSessionPasswords({ ...viewB, s1: [{ name: 'Enable', password: 'en-B' }] }, { fromView: true });
  await sync(A); await sync(B);
  sec = fileSecrets(TEAM);
  assert.deepEqual(sec['sessionpw:s3'], [{ name: 'Passwort', password: 'con-A' }], 'Änderung von A bleibt');
  assert.deepEqual(sec['sessionpw:s1'], [{ name: 'Enable', password: 'en-B' }], 'Änderung von B bleibt');
  assert.deepEqual(A.store.getSessionPasswords(), B.store.getSessionPasswords());

  // ---------- Löschen: B entfernt Ordner-Passwort und Makro-Passwörter → A löscht auch lokal, lädt nicht wieder hoch ----------
  B.store.getFolderPasswords({ trackView: true });
  await B.store.saveFolderPasswords({ Lab: 'pw-lab-2', 'Lab/Switches': 'pw-sw' }, { fromView: true });
  B.store.getSessionPasswords({ trackView: true });
  await B.store.saveSessionPasswords({ s1: [{ name: 'Enable', password: 'en-B' }] }, { fromView: true });
  await sync(A); await sync(A);
  assert.equal(A.store.getFolderPasswords().Privat, undefined);
  assert.equal(A.read('folder-passwords.json').Privat, undefined, 'A: lokale Kopie gelöscht');
  assert.equal(A.store.getSessionPasswords().s3, undefined);
  assert.equal(A.read('session-passwords.json').s3, undefined);
  sec = fileSecrets(TEAM);
  assert.equal(sec['folder:Privat'], undefined, 'nicht wieder hochgeladen');
  assert.equal(sec['sessionpw:s3'], undefined);
  assert.ok(sec['~deleted']['folder:Privat'] && sec['~deleted']['sessionpw:s3'], 'Löschvermerke');

  // ---------- Session-Passwort: B löscht es → A auch ----------
  const sessB = B.store.getSessions({ trackView: true });
  await B.store.saveSessions(sessB.map(s => (s.id === 's1' ? { ...s, password: '' } : s)), { fromView: true });
  await sync(A);
  assert.equal(A.store.getSessions().find(s => s.id === 's1').password, undefined);
  assert.equal(fileSecrets(TEAM).s1, undefined);
  // … und setzt es neu
  await B.store.saveSessions(B.store.getSessions({ trackView: true }).map(s => (s.id === 's1' ? { ...s, password: 'pw-fw1-neu' } : s)), { fromView: true });
  await sync(A);
  assert.equal(A.store.getSessions().find(s => s.id === 's1').password, 'pw-fw1-neu');
  assert.ok(!fileSecrets(TEAM)['~deleted'] || !fileSecrets(TEAM)['~deleted'].s1, 'Löschvermerk aufgehoben');

  // ---------- ältere Version entfernt beim Speichern alle Einträge außer Session-Passwörtern ----------
  {
    const raw = JSON.parse(fileText());
    const s = decryptSecrets(raw.secrets, TEAM);
    const old = Object.fromEntries(Object.entries(s).filter(([k]) => !k.includes(':') && k !== '~deleted'));
    raw.secrets = require(path.join(SRC, 'config-io.js')).encryptSecrets(old, TEAM);
    raw.rev += 1;
    fs.writeFileSync(path.join(share, FILE), JSON.stringify(raw, null, 2));
  }
  await sync(A);
  sec = fileSecrets(TEAM);
  assert.equal(sec['folder:Lab'], 'pw-lab-2', 'aus lokaler Kopie wieder hochgeladen');
  assert.deepEqual(sec['sessionpw:s1'], [{ name: 'Enable', password: 'en-B' }]);
  assert.equal(sec['folder:Privat'], undefined, 'Gelöschtes bleibt gelöscht');

  // ---------- Session löschen entfernt ihre Makro-Passwörter aus der Datei ----------
  await sync(B);
  await B.store.saveSessions(B.store.getSessions({ trackView: true }).filter(s => s.id !== 's1'), { fromView: true });
  sec = fileSecrets(TEAM);
  assert.equal(sec['sessionpw:s1'], undefined);
  assert.equal(sec.s1, undefined);
  assert.equal(sec['folder:Lab'], 'pw-lab-2', 'Ordner-Passwörter bleiben');

  // ---------- Rechner C mit falscher Passphrase: keine Passwörter aus dem Netzordner, Datei bleibt intakt ----------
  const C = machine('C');
  await C.store.masterSetup('Master-Test-1');
  await C.store.sharedEnable({ dir: share, mode: 'use', teamPass: 'ganz-andere-passphrase' });
  assert.equal((await C.store.sharedStatus()).secretsState, 'mismatch');
  assert.deepEqual(C.store.getFolderPasswords(), {});
  assert.deepEqual(C.store.getSessionPasswords(), {});
  await C.store.saveFolderPasswords({ Lab: 'nur-C' });
  assert.equal(fileSecrets(TEAM)['folder:Lab'], 'pw-lab-2', 'C kann das Passwortfach nicht ändern');
  assert.equal(C.store.getFolderPasswords().Lab, 'nur-C', 'C speichert lokal');

  // ---------- Trennen: B behält alles lokal ----------
  await B.store.sharedDisable();
  assert.equal(B.store.getFolderPasswords().Lab, 'pw-lab-2');
  assert.equal(B.store.getSessions().find(s => s.id === 's2').name, 'sw1');

  for (const m of [A, B, C]) m.store.sharedDisable().catch(() => {});
  fs.rmSync(root, { recursive: true, force: true });
  console.log('shared-passwords-unit: PASS');
  process.exit(0);
})().catch((e) => { console.error(e); fs.rmSync(root, { recursive: true, force: true }); process.exit(1); });
