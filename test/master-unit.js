'use strict';
/* Unit: Masterpasswort (ab 1.9.21)
 * - ohne Masterpasswort werden keine neuen Passwörter gespeichert, der Rest der Session schon
 * - vorhandene Passwörter (Schlüsselbund/DPAPI) werden beim Festlegen umgeschlüsselt, nach dem Neustart gesperrt
 * - gesperrt: Speichern anderer Änderungen verliert kein Passwort, auch nicht im Netzordner
 * - falsches Passwort, Ändern, Sperren, Zurücksetzen
 * Aufruf: node test/master-unit.js */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mact-master-'));
const SRC = path.join(__dirname, '..', 'src');
const storePath = require.resolve(path.join(SRC, 'store.js'));
const { decryptSecrets } = require(path.join(SRC, 'config-io.js'));
const { FILE } = require(path.join(SRC, 'shared.js'));
const MP = 'Master-Passwort-1';
const TEAM = 'Team-Passphrase-1';
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

/** (Neu-)Start von MacT-1000 mit dem Datenordner name */
function start(name) {
  const ud = path.join(root, name);
  fs.mkdirSync(ud, { recursive: true });
  const electron = { app: { getPath: () => ud, getVersion: () => '0.0.0' }, safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (v) => Buffer.from('KC' + Buffer.from(v, 'utf8').toString('hex')),
    decryptString: (b) => { const s = b.toString(); if (!s.startsWith('KC')) throw new Error('fremd'); return Buffer.from(s.slice(2), 'hex').toString('utf8'); } } };
  const orig = Module._load;
  Module._load = function (req) { return req === 'electron' ? electron : orig.apply(this, arguments); };
  delete require.cache[storePath];
  let store;
  try { store = require(storePath); } finally { Module._load = orig; }
  delete require.cache[storePath];
  const events = [];
  store.initShared((t, p) => events.push([t, p]), '9.9.9');
  return { store, ud, events, text: (f) => fs.readFileSync(path.join(ud, f), 'utf8'), json: (f) => JSON.parse(fs.readFileSync(path.join(ud, f), 'utf8')) };
}
const kc = (v) => Buffer.from('KC' + Buffer.from(v, 'utf8').toString('hex')).toString('base64');
const pw = (m, id) => (m.store.getSessions().find(s => s.id === id) || {}).password;

(async () => {
  // ---------- 1) neu: ohne Masterpasswort kein Speichern ----------
  let A = start('A');
  assert.deepEqual({ ...A.store.masterStatus() }, { configured: false, unlocked: false, locked: false, stored: false, lockedFolders: [], timeout: 30 });
  let r = await A.store.saveSessions([{ id: 's1', name: 'fw', type: 'ssh', host: 'h', password: 'geheim-1' }], { fromView: true });
  assert.equal(r.passwordsSkipped, 1);
  assert.equal(A.store.getSessions()[0].name, 'fw', 'Session selbst ist gespeichert');
  assert.equal(pw(A, 's1'), undefined);
  // Abfrage im Fenster legt das Masterpasswort fest; gleichzeitige Speichervorgänge fragen nur einmal
  await sleep(2100);
  let asks = 0;
  A.store.setMasterPrompt(async () => { asks++; await sleep(20); await A.store.masterSetup(MP); });
  const [r1, r2] = await Promise.all([
    A.store.saveSessions([{ id: 's1', name: 'fw', type: 'ssh', host: 'h', password: 'geheim-1' }], { fromView: true }),
    A.store.saveSessionPasswords({ s1: [{ name: 'Enable', password: 'geheim-2' }] }, { fromView: true })]);
  assert.equal(asks, 1);
  assert.ok(r1.ok && !r1.passwordsSkipped && r2.ok && !r2.passwordsSkipped);
  await A.store.saveFolderPasswords({ Lab: 'geheim-3' }, { fromView: true });
  assert.equal(pw(A, 's1'), 'geheim-1');
  for (const f of fs.readdirSync(A.ud)) for (const p of ['geheim-1', 'geheim-2', 'geheim-3', MP]) assert.ok(!A.text(f).includes(p), `Klartext in ${f}`);
  assert.ok(A.json('sessions.json')[0].passwordEnc.startsWith('mp1:'));
  await assert.rejects(A.store.masterSetup('noch-eins-123'), /bereits/);

  // ---------- 2) Neustart: gesperrt, dann entsperren ----------
  A = start('A');
  assert.equal(A.store.masterStatus().locked, true);
  let s = A.store.getSessions()[0];
  assert.ok(s.password === undefined && s.passwordLocked);
  assert.deepEqual(A.store.getFolderPasswords(), {});
  // gesperrt andere Änderungen speichern: Passwörter bleiben erhalten
  const list = A.store.getSessions({ trackView: true }); A.store.getFolderPasswords({ trackView: true }); A.store.getSessionPasswords({ trackView: true });
  list[0].name = 'fw-neu';
  r = await A.store.saveSessions(list, { fromView: true });
  assert.ok(r.ok && !r.passwordsSkipped);
  await A.store.saveFolderPasswords({}, { fromView: true });
  // neues Passwort ohne Entsperren: nicht gespeichert, altes bleibt
  r = await A.store.saveSessions([{ ...list[0], passwordEnc: undefined, passwordLocked: undefined, password: 'anders' }], { fromView: true });
  assert.equal(r.passwordsSkipped, 1);
  assert.equal((await A.store.masterUnlock('falsch-falsch')).ok, false);
  assert.equal(A.store.masterStatus().unlocked, false);
  assert.equal((await A.store.masterUnlock(MP)).ok, true);
  assert.equal(pw(A, 's1'), 'geheim-1');
  assert.equal(A.store.getSessions()[0].name, 'fw-neu');
  assert.deepEqual(A.store.getFolderPasswords(), { Lab: 'geheim-3' });
  assert.deepEqual(A.store.getSessionPasswords(), { s1: [{ name: 'Enable', password: 'geheim-2' }] });
  // Sitzungspasswort löschen geht ohne Abfrage; ändern des Masterpassworts
  assert.equal((await A.store.masterChange('falsch-falsch', 'Neues-Master-2')).ok, false);
  await assert.rejects(A.store.masterChange(MP, 'kurz'), /mindestens 8/);
  assert.equal((await A.store.masterChange(MP, 'Neues-Master-2')).ok, true);
  await A.store.masterLock();
  assert.equal(pw(A, 's1'), undefined);
  assert.equal((await A.store.masterUnlock(MP)).ok, false, 'altes Masterpasswort gilt nicht mehr');
  assert.equal((await A.store.masterUnlock('Neues-Master-2')).ok, true);
  assert.equal(pw(A, 's1'), 'geheim-1');

  // ---------- 3) Übernahme aus 1.9.20 (Schlüsselbund) inkl. Server-Passwort ----------
  const old = path.join(root, 'B'); fs.mkdirSync(old);
  const put = (f, d) => fs.writeFileSync(path.join(old, f), JSON.stringify(d));
  put('sessions.json', [{ id: 'o1', name: 'alt', passwordEnc: kc('alt-1') }, { id: 'o2', name: 'fremd', passwordEnc: 'AAAA' }]);
  put('folder-passwords.json', { Lab: 'enc:' + kc('alt-2') });
  put('session-passwords.json', { o1: [{ name: 'Enable', value: 'enc:' + kc('alt-3') }] });
  put('settings.json', { servers: { ftp: { user: 'u', passwordEnc: 'enc:' + kc('alt-4') } } });
  let B = start('B');
  assert.ok(B.store.masterStatus().stored && !B.store.masterStatus().configured);
  assert.equal(pw(B, 'o1'), 'alt-1', 'vor dem Festlegen weiter nutzbar');
  r = await B.store.saveSessions(B.store.getSessions().map(x => ({ ...x, name: x.name + '!' })));
  assert.ok(r.ok && !r.passwordsSkipped, 'unveränderte Passwörter brauchen keine Abfrage');
  await B.store.masterSetup(MP);
  for (const f of ['sessions.json', 'folder-passwords.json', 'session-passwords.json', 'settings.json']) for (const p of ['alt-1', 'alt-2', 'alt-3', 'alt-4']) assert.ok(!B.text(f).includes(kc(p)), f + ' umgeschlüsselt');
  assert.equal(B.json('sessions.json')[1].passwordEnc, 'AAAA', 'nicht lesbarer Eintrag bleibt');
  B = start('B');
  assert.equal(pw(B, 'o1'), undefined);
  assert.equal(await B.store.openServerPassword(B.json('settings.json').servers.ftp.passwordEnc), '');
  await B.store.masterUnlock(MP);
  assert.equal(pw(B, 'o1'), 'alt-1');
  assert.equal(await B.store.openServerPassword(B.json('settings.json').servers.ftp.passwordEnc), 'alt-4');

  // ---------- 4) Netzwerk-Konfiguration mit Team-Passphrase ----------
  const share = path.join(root, 'share'); fs.mkdirSync(share);
  const net = () => decryptSecrets(JSON.parse(fs.readFileSync(path.join(share, FILE), 'utf8')).secrets, TEAM);
  await B.store.sharedEnable({ dir: share, mode: 'upload', teamPass: TEAM });
  assert.equal(net().o1, 'alt-1');
  let C = start('C');
  await assert.rejects(C.store.sharedEnable({ dir: share, mode: 'use', teamPass: TEAM }), /Masterpasswort/);
  await C.store.masterSetup('Anderes-Master-3');
  await C.store.sharedEnable({ dir: share, mode: 'use', teamPass: TEAM });
  assert.equal(pw(C, 'o1'), 'alt-1', 'jeder Rechner hat sein eigenes Masterpasswort');
  // C gesperrt neu gestartet: speichert andere Änderungen, Team-Passwörter bleiben
  C = start('C'); await sleep(300);
  assert.equal(pw(C, 'o1'), undefined);
  const cl = C.store.getSessions({ trackView: true });
  assert.ok((await C.store.sharedStatus()).secretsLocked);
  // B ergänzt ein Passwort, das C lokal noch nicht kennt
  await B.store.saveSessions([...B.store.getSessions(), { id: 'n1', name: 'neu', type: 'ssh', password: 'nur-im-netz' }]);
  await C.store.sharedSyncNow();
  const cl2 = C.store.getSessions({ trackView: true });
  cl2.find(x => x.id === 'n1').name = 'umbenannt';
  await C.store.saveSessions(cl2, { fromView: true });
  assert.equal(net().n1, 'nur-im-netz'); assert.equal(net().o1, 'alt-1');
  // erst beim Speichern entsperren: Passwörter, die das Fenster gesperrt nicht sah, werden nicht gelöscht
  C.store.setMasterPrompt(async () => { await C.store.masterUnlock('Anderes-Master-3'); });
  const cl3 = C.store.getSessions({ trackView: true });
  const o1 = cl3.find(x => x.id === 'o1'); delete o1.passwordEnc; delete o1.passwordLocked; o1.password = 'von-C';
  r = await C.store.saveSessions(cl3, { fromView: true });
  assert.ok(!r.passwordsSkipped);
  await sleep(700);
  assert.equal(net().n1, 'nur-im-netz'); assert.equal(net().o1, 'von-C');
  assert.equal(pw(C, 'n1'), 'nur-im-netz'); assert.equal(pw(C, 'o1'), 'von-C');
  assert.equal(cl.length, 2);
  // offline geändertes Passwort überlebt Beenden + gesperrten Start und wird nach dem Entsperren hochgeladen
  fs.renameSync(share, share + '-weg');
  r = await C.store.saveSessions(C.store.getSessions().map(x => (x.id === 'o1' ? { ...x, password: 'offline' } : x)));
  assert.ok(r.pending);
  await C.store.sharedSyncNow();
  C.store.setMasterPrompt(null);
  C = start('C');
  fs.renameSync(share + '-weg', share);
  await C.store.sharedSyncNow(); await sleep(200);
  assert.equal(net().o1, 'von-C');
  await C.store.masterUnlock('Anderes-Master-3'); await sleep(900);
  assert.equal(net().o1, 'offline');
  // Trennen braucht gesperrt das Masterpasswort
  await C.store.masterLock();
  await assert.rejects(C.store.sharedDisable(), /Masterpasswort/);

  // ---------- 5) Zurücksetzen ----------
  await C.store.masterReset(); await sleep(300);
  assert.deepEqual([C.store.masterStatus().configured, C.store.masterStatus().stored], [false, false]);
  for (const f of fs.readdirSync(C.ud)) assert.ok(!C.text(f).includes('mp1:'), f);
  assert.equal(net().o1, 'offline', 'Netzordner bleibt unberührt');
  await A.store.masterReset();
  assert.equal(A.store.getSessions()[0].name, 'fw-neu'); assert.equal(pw(A, 's1'), undefined);

  // ---------- 6) Zeitlimit ----------
  for (const [v, want] of [[5, 5], ['abc', 30], [0, 30], [99999, 3600]]) {
    await A.store.saveSettings({ ...A.store.getSettings(), masterTimeout: v });
    assert.equal(A.store.masterStatus().timeout, want);
  }
  console.log('PASS master password: setup/unlock/change/lock/reset, migration, locked saving, team passwords, timeout');
  fs.rmSync(root, { recursive: true, force: true });
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
