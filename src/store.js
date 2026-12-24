'use strict';
const { app, safeStorage } = require('electron');
const fs = require('fs');
const path = require('path');
const { Vault, isSealed } = require('./vault');

const DEFAULT_SETTINGS = {
  fontFamily: process.platform === 'win32' ? '"Cascadia Mono", Consolas, "Courier New", monospace' : 'Menlo, "SF Mono", Monaco, "Courier New", monospace',
  fontSize: 13,
  scrollback: 10000,
  cursorStyle: 'block',
  cursorBlink: true,
  copyOnSelect: true,
  fxSyncShell: true,
  rightClickPaste: true,
  confirmMultiPaste: true,
  theme: 'standard',
  sidebarVisible: true,
  topbarVisible: true,
  rdpMode: 'external',
  defaultShell: '',
  loadKeychainKeys: true,
  updateCheck: true,
  autoUpdate: true,
  masterTimeout: 30, // Sekunden, die beim Start und bei der ersten Nutzung auf das Masterpasswort gewartet wird
  language: 'auto'
};

function dir() {
  const d = app.getPath('userData');
  fs.mkdirSync(d, { recursive: true });
  return d;
}
function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(path.join(dir(), file), 'utf8')); }
  catch (_) { return fallback; }
}
// ---------- Versionskennung der lokalen Konfiguration ----------
const META_FILE = 'config-meta.json';
const CONFIG_FILES = new Set(['sessions.json', 'settings.json', 'passwords.json']);
let startMeta; // Stand beim Programmstart (= mit welcher Version die geladene Konfiguration geschrieben wurde)
// Version aus package.json (gleich app.getVersion() im fertigen Programm, auch beim Start aus dem Quellcode korrekt)
const appVersion = () => { try { return require('../package.json').version || app.getVersion(); } catch (_) { return ''; } };
function readMeta() {
  try { return JSON.parse(fs.readFileSync(path.join(dir(), META_FILE), 'utf8')) || {}; } catch (_) { return {}; }
}
function captureStartMeta() {
  if (startMeta !== undefined) return;
  const m = readMeta();
  const hasConfig = ['sessions.json', 'settings.json'].some(f => fs.existsSync(path.join(dir(), f)));
  startMeta = { writtenWith: m.writtenWith || '', newestAppVersion: maxVer(m.newestAppVersion, m.writtenWith), writtenAt: m.writtenAt || '', hasConfig };
}
function stampMeta() {
  captureStartMeta();
  const m = readMeta();
  const v = appVersion();
  const out = { app: 'MacT-1000', writtenWith: v, writtenAt: new Date().toISOString(), newestAppVersion: maxVer(m.newestAppVersion, m.writtenWith, v) };
  const p = path.join(dir(), META_FILE);
  try { fs.writeFileSync(p + '.tmp', JSON.stringify(out, null, 2), { mode: 0o600 }); fs.renameSync(p + '.tmp', p); } catch (_) {}
}
function localVersionInfo() {
  captureStartMeta();
  const v = appVersion();
  const cur = readMeta();
  return {
    // geladen = Stand beim Start; aktuell = nach eigenen Änderungen
    loadedWith: startMeta.writtenWith, loadedNewest: startMeta.newestAppVersion, loadedAt: startMeta.writtenAt, hasConfig: startMeta.hasConfig,
    writtenWith: cur.writtenWith || '', writtenAt: cur.writtenAt || '', newestAppVersion: maxVer(cur.newestAppVersion, cur.writtenWith),
    newer: isNewer(startMeta.newestAppVersion, v)
  };
}
async function versionInfo() {
  const v = appVersion();
  const out = { app: v, local: localVersionInfo(), shared: null };
  if (active()) {
    const st = shared.status();
    out.shared = { writtenWith: st.writtenWith, newestAppVersion: st.newestAppVersion, updatedBy: st.updatedBy, updatedAt: st.updatedAt, rev: st.rev, newer: st.newer };
  }
  return out;
}

function writeJson(file, data) {
  if (CONFIG_FILES.has(file)) stampMeta();
  const p = path.join(dir(), file);
  const tmp = p + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, p);
}

// ---------- Masterpasswort ----------
// Neue Passwörter werden nur mit Masterpasswort gespeichert (vault.js). Einträge aus Versionen vor 1.9.21 (safeStorage =
// Schlüsselbund bzw. DPAPI) bleiben lesbar, bis ein Masterpasswort festgelegt ist, und werden dann umgeschlüsselt.
const vault = new Vault(dir);
let masterPrompt = null;  // fragt im Fenster nach dem Masterpasswort (festlegen oder entsperren)
let asking = null;        // laufende Abfrage (gleichzeitige Speichervorgänge teilen sie sich)
let declinedAt = 0;
/** Masterpasswort sicherstellen → { ok, asked } */
async function needMaster(reason = 'save') {
  if (vault.unlocked) return { ok: true, asked: false };
  if (!masterPrompt || Date.now() - declinedAt < 2000) return { ok: false, asked: true };
  if (!asking) {
    asking = Promise.resolve().then(() => masterPrompt(reason)).catch(() => {}).then(() => { if (!vault.unlocked) declinedAt = Date.now(); asking = null; });
  }
  await asking;
  return { ok: vault.unlocked, asked: true };
}
/** Fenster neu laden lassen: nach dem Entsperren stehen Passwörter bereit, nach dem Ablehnen wurde eins nicht gespeichert */
const reloadWindow = () => notifyFn('changed', { silent: true, master: true });

function enc(pw, required = false) {
  if (vault.configured) return { passwordEnc: vault.seal(pw) };
  try { if (safeStorage.isEncryptionAvailable()) return { passwordEnc: safeStorage.encryptString(pw).toString('base64') }; } catch (_) {}
  if (required) throw new Error('IMPORT_SECURE_STORAGE');
  return { password: pw };
}
function dec(s) {
  if (s.passwordEnc) {
    if (vault.locked) return { ...s, passwordLocked: true };
    if (isSealed(s.passwordEnc)) {
      try { return { ...s, password: vault.open(s.passwordEnc), passwordEnc: undefined }; }
      catch (_) { return { ...s, passwordLocked: true }; }
    }
    try { return { ...s, password: safeStorage.decryptString(Buffer.from(s.passwordEnc, 'base64')), passwordEnc: undefined }; }
    catch (_) { return { ...s, passwordLocked: true }; } // verschlüsselt behalten statt still zu verwerfen
  }
  return s;
}

// ---------------------------------------------------------------------
// Gemeinsame Konfiguration auf Netzlaufwerk
// ---------------------------------------------------------------------
const { SharedConfig, DEFAULT_BACKUP_KEEP } = require('./shared');
const { eq, clone } = require('./merge3');
const { maxVer, isNewer } = require('./version');
const configIO = require('./config-io');

// immer gemeinsam (sobald ein Netzordner gewählt ist)
const ALWAYS_SHARED = ['macros', 'triggers', 'bannerPresets', 'sessionFolders', 'configBackupKeep'];
// niemals gemeinsam – gehören zum jeweiligen Rechner
const LOCAL_ONLY = new Set(['language', 'windowWidth', 'windowHeight', 'sidebarWidth', 'sidebarVisible', 'topbarVisible', 'rdpMode', 'downloadDir', 'defaultShell',
  'loadKeychainKeys', 'masterTimeout', 'updateCheck', 'autoUpdate', 'extAllow', 'extDistribute', 'extTrusted', 'copySelV1523', 'tftpDir', 'tftpPort', 'tftpHost', 'tftpAllowWrite', 'tftpOverwrite', 'servers', 'sharedDir', 'sharedAllSettings', 'sharedTeamPassEnc', 'sharedTeamPass',
  'shareAllow', 'shareExtNoConfirm', 'sharePort', 'shareBind', 'shareViewerName']);

let shared = null;
let notifyFn = () => {};
const view = { sessions: null, settings: null, secrets: null, blind: false }; // blind = mit gesperrtem Masterpasswort geladen; Stand, den das Fenster zuletzt geladen hat

const localSettingsRaw = () => readJson('settings.json', {});
const localSettings = () => ({ ...DEFAULT_SETTINGS, ...localSettingsRaw() });
const isSharedKey = (k, ls) => ALWAYS_SHARED.includes(k) || (!!ls.sharedAllSettings && !LOCAL_ONLY.has(k));
const active = () => !!(shared && shared.enabled);
const stripPw = (s) => { if (!s || typeof s !== 'object') return s; const { password, passwordEnc, passwordLocked, ...r } = s; return r; };

function encLocal(str) {
  if (vault.configured) return vault.seal(str);
  try { if (safeStorage.isEncryptionAvailable()) return 'enc:' + safeStorage.encryptString(str).toString('base64'); } catch (_) {}
  return 'raw:' + Buffer.from(str, 'utf8').toString('base64');
}
function decLocal(v) {
  if (typeof v !== 'string') throw new Error('leer');
  if (vault.locked) throw new Error('MASTER_LOCKED');
  if (isSealed(v)) return vault.open(v);
  if (v.startsWith('enc:')) return safeStorage.decryptString(Buffer.from(v.slice(4), 'base64'));
  if (v.startsWith('raw:')) return Buffer.from(v.slice(4), 'base64').toString('utf8');
  throw new Error('unbekannt');
}
// ---------- Standard-Passwörter für Session-Ordner ----------
// Gilt für alle SSH-/Telnet-Sessions im Ordner (und in Unterordnern), die kein eigenes Passwort haben.
// Nur lokal und verschlüsselt (Schlüsselbund bzw. DPAPI) – wird nicht über den Netzordner verteilt.
const FOLDER_PW_FILE = 'folder-passwords.json';
const cleanFolder = value => String(value || '').split('/').map(part => part.trim()).filter(Boolean).join('/');
const insideFolder = (value, root) => {
  const folder = cleanFolder(value);
  return folder === root || folder.startsWith(root + '/');
};
function localFolderPasswords() {
  const out = {};
  for (const [f, v] of Object.entries(readJson(FOLDER_PW_FILE, {}))) { try { out[f] = decLocal(v); } catch (_) {} }
  return out;
}
let folderView = null; // Stand, den das Fenster zuletzt geladen hat (Speichern übernimmt nur die eigenen Änderungen)
/** Ordner-Passwörter: lokal, bei Team-Passphrase zusätzlich aus dem Passwortfach der Netzwerk-Konfiguration (hat Vorrang) */
function getFolderPasswords({ trackView = false } = {}) {
  const out = localFolderPasswords();
  const sec = teamSecretsNow();
  if (sec) {
    const tomb = tombOf(sec);
    for (const f of Object.keys(out)) if (tomb[FOLDER_KEY + f] && sec[FOLDER_KEY + f] === undefined) delete out[f];
    for (const [k, v] of Object.entries(sec)) if (k.startsWith(FOLDER_KEY) && typeof v === 'string' && v) out[k.slice(FOLDER_KEY.length)] = v;
  }
  if (trackView) folderView = { ...out };
  return out;
}
async function saveFolderPasswords(map, { fromView = false } = {}) {
  const next = {};
  for (const [f, pw] of Object.entries(map || {})) if (f && typeof pw === 'string' && pw) next[f] = pw;
  // Fenster: nur eigene Änderungen gegenüber dem geladenen Stand (Änderungen anderer Rechner bleiben erhalten)
  const base = (fromView && folderView) || getFolderPasswords();
  const set = {}, del = [];
  for (const [f, pw] of Object.entries(next)) if (base[f] !== pw) set[f] = pw;
  // Umbenannte/verschobene Ordner behalten ihr Passwort auch ohne neues Entsperren
  const master = Object.keys(set).length ? await needMaster('save') : { ok: true, asked: false };
  let skipped = 0;
  if (!master.ok) for (const f of Object.keys(set)) { delete set[f]; if (base[f] === undefined) delete next[f]; else next[f] = base[f]; skipped++; }
  for (const f of Object.keys(base)) if (!(f in next)) del.push(f);
  // lokal: nicht entschlüsselbare Einträge (z.B. anderer Benutzer) bleiben, sofern nicht ausdrücklich gesetzt/gelöscht
  const raw = readJson(FOLDER_PW_FILE, {});
  for (const [f, pw] of Object.entries(set)) raw[f] = encLocal(pw);
  for (const f of del) delete raw[f];
  writeJson(FOLDER_PW_FILE, raw);
  folderView = { ...next };
  const tset = {};
  for (const [f, pw] of Object.entries(set)) tset[FOLDER_KEY + f] = pw;
  const r = await commitSecrets(tset, del.map(f => FOLDER_KEY + f));
  if (master.asked) reloadWindow();
  return { passwordsSkipped: skipped, ok: !r || r.ok, pending: !!(r && r.pending), error: (r && r.error) || '', count: Object.keys(raw).length };
}

// ---------- Weitere Passwörter einer Session (für Makros, {{Name}}) ----------
// Je Session-ID eine Liste { name, password }. Lokal verschlüsselt (Schlüsselbund bzw. DPAPI); mit Team-Passphrase
// zusätzlich im Passwortfach der Netzwerk-Konfiguration („sessionpw:<ID>“, hat Vorrang).
const SESSION_PW_FILE = 'session-passwords.json';
const validPwName = (n) => typeof n === 'string' && n.trim() && !/[{}]/.test(n) && n.length <= 64;
function decodePwList(list) {
  const items = [];
  for (const x of Array.isArray(list) ? list : []) {
    if (!x || !validPwName(x.name)) continue;
    try { items.push({ name: x.name, password: decLocal(x.value) }); } catch (_) { items.push({ name: x.name, password: '', locked: true }); }
  }
  return items;
}
function localSessionPasswords() {
  const out = {};
  for (const [id, list] of Object.entries(readJson(SESSION_PW_FILE, {}))) { const items = decodePwList(list); if (items.length) out[id] = items; }
  return out;
}
const plainPwList = (v) => (Array.isArray(v) ? v.filter(x => x && validPwName(x.name) && typeof x.password === 'string' && x.password).map(x => ({ name: x.name.trim(), password: x.password })) : []);
let spwView = null;
function getSessionPasswords({ trackView = false } = {}) {
  const out = localSessionPasswords();
  const sec = teamSecretsNow();
  if (sec) {
    const tomb = tombOf(sec);
    for (const id of Object.keys(out)) if (tomb[SPW_KEY + id] && sec[SPW_KEY + id] === undefined) delete out[id];
    for (const [k, v] of Object.entries(sec)) if (k.startsWith(SPW_KEY)) { const l = plainPwList(v); if (l.length) out[k.slice(SPW_KEY.length)] = l; }
  }
  if (trackView) spwView = clone(out);
  return out;
}
function normPwList(list) {
  const out = []; const seen = new Set();
  for (const x of Array.isArray(list) ? list : []) {
    if (!x || !validPwName(x.name)) continue;
    const name = x.name.trim();
    if (seen.has(name)) continue;
    const password = typeof x.password === 'string' ? x.password : '';
    if (!password && !x.locked) continue;
    seen.add(name);
    out.push(password ? { name, password } : { name, password: '', locked: true });
  }
  return out;
}
async function saveSessionPasswords(map, { fromView = false } = {}) {
  map = map && typeof map === 'object' ? map : {};
  const base = (fromView && spwView) || getSessionPasswords();
  const isNew = (id, x) => !x.locked && !normPwList(base[id]).some(y => y.name === x.name && y.password === x.password);
  const adds = Object.keys(map).some(id => normPwList(map[id]).some(x => isNew(id, x)));
  const master = adds ? await needMaster('save') : { ok: true, asked: false };
  let skipped = 0;
  if (!master.ok) {
    map = { ...map };
    for (const id of Object.keys(map)) {
      const old = normPwList(base[id]);
      map[id] = normPwList(map[id]).map(x => { if (!isNew(id, x)) return x; skipped++; return old.find(y => y.name === x.name); }).filter(Boolean);
    }
  }
  const raw = readJson(SESSION_PW_FILE, {});
  const sec = teamSecretsNow();
  const tset = {}, tdel = [];
  const next = {};
  for (const id of new Set([...Object.keys(base), ...Object.keys(map)])) {
    if (!id) continue;
    const n = normPwList(map[id]);
    if (n.length) next[id] = n;
    if (eq(n, normPwList(base[id]))) continue; // unverändert
    // lokal: nicht entschlüsselbar und nicht neu eingegeben → alten Eintrag behalten
    const old = Array.isArray(raw[id]) ? raw[id] : [];
    const items = [];
    for (const x of n) {
      if (x.locked) { const o = old.find(y => y && y.name === x.name); if (o) items.push(o); }
      else items.push({ name: x.name, value: encLocal(x.password) });
    }
    if (items.length) raw[id] = items; else delete raw[id];
    if (sec) {
      const netOld = plainPwList(sec[SPW_KEY + id]);
      const l = n.map(x => (x.locked ? netOld.find(y => y.name === x.name) : x)).filter(Boolean);
      if (l.length) tset[SPW_KEY + id] = l; else if (sec[SPW_KEY + id] !== undefined) tdel.push(SPW_KEY + id);
    }
  }
  writeJson(SESSION_PW_FILE, raw);
  spwView = clone(next);
  const r = await commitSecrets(tset, tdel);
  if (master.asked) reloadWindow();
  return { passwordsSkipped: skipped, ok: !r || r.ok, pending: !!(r && r.pending), error: (r && r.error) || '', count: Object.keys(raw).length };
}

// ---------- Alle Passwörter im Passwortfach der Netzwerk-Konfiguration (Team-Passphrase) ----------
// secrets (in der Datei AES-256-GCM-verschlüsselt mit der Team-Passphrase):
//   <Session-ID>            Passwort der Session
//   folder:<Ordnerpfad>     Standard-Passwort des Ordners
//   sessionpw:<Session-ID>  weitere Passwörter der Session für Makros [{ name, password }]
//   ~deleted                Löschvermerke { Schlüssel: Zeitpunkt }, damit andere Rechner ihre lokale Kopie auch löschen
// Die lokalen Dateien (passwords.json, folder-passwords.json, session-passwords.json) werden bei jeder Änderung im
// Netzordner nachgeführt. Lokale Einträge, die im Fach fehlen und keinen Löschvermerk haben (noch nie geteilt oder von
// einer älteren Version beim Speichern entfernt), werden wieder hochgeladen.
const FOLDER_KEY = 'folder:';
const SPW_KEY = 'sessionpw:';
const TOMB = '~deleted';
const TOMB_DAYS = 365;
const isSpecialKey = (k) => k === TOMB || k.startsWith(FOLDER_KEY) || k.startsWith(SPW_KEY);
const teamOn = () => !!(active() && shared.teamSecrets && shared.local.secrets && typeof shared.local.secrets === 'object');
const teamSecretsNow = () => (teamOn() ? shared.local.secrets : null);
const tombOf = (sec) => (sec && sec[TOMB] && typeof sec[TOMB] === 'object' && !Array.isArray(sec[TOMB]) ? sec[TOMB] : {});
/** set = { Schlüssel: Wert }, del = [Schlüssel] → neues Passwortfach (Löschungen mit Löschvermerk, alte Vermerke fallen weg) */
function applySecretChanges(sec, set = {}, del = []) {
  const out = { ...(sec || {}) };
  const tomb = { ...tombOf(sec) };
  const now = Date.now();
  for (const [k, v] of Object.entries(set)) { out[k] = v; delete tomb[k]; }
  for (const k of del) { delete out[k]; tomb[k] = now; }
  for (const [k, t] of Object.entries(tomb)) if (!(Number(t) > now - TOMB_DAYS * 864e5)) delete tomb[k];
  if (Object.keys(tomb).length) out[TOMB] = tomb; else delete out[TOMB];
  return out;
}
async function commitSecrets(set = {}, del = []) {
  if (!teamOn() || (!Object.keys(set).length && !del.length)) return null;
  const r = await shared.commit({ ...shared.local, secrets: applySecretChanges(shared.local.secrets, set, del) });
  return r;
}
/** Netzordner → lokale Kopien (neue/geänderte Werte schreiben, Einträge mit Löschvermerk entfernen) */
function mirrorTeamSecrets() {
  if (!teamOn()) return;
  const sec = shared.local.secrets;
  const tomb = tombOf(sec);
  const ids = new Set(shared.local.sessions.map(s => s.id));
  const pw = readJson('passwords.json', {});
  let ch = false;
  for (const id of ids) {
    const v = sec[id];
    if (typeof v === 'string' && v) {
      let cur = null;
      try { if (pw[id]) cur = dec({ ...pw[id] }).password; } catch (_) {}
      if (cur !== v) { pw[id] = enc(v); ch = true; }
    } else if (tomb[id] && pw[id]) { delete pw[id]; ch = true; }
  }
  if (ch) writeJson('passwords.json', pw);
  const fraw = readJson(FOLDER_PW_FILE, {});
  ch = false;
  for (const [k, v] of Object.entries(sec)) {
    if (!k.startsWith(FOLDER_KEY) || typeof v !== 'string' || !v) continue;
    const f = k.slice(FOLDER_KEY.length);
    let cur = null;
    try { cur = decLocal(fraw[f]); } catch (_) {}
    if (cur !== v) { fraw[f] = encLocal(v); ch = true; }
  }
  for (const f of Object.keys(fraw)) if (tomb[FOLDER_KEY + f] && sec[FOLDER_KEY + f] === undefined) { delete fraw[f]; ch = true; }
  if (ch) writeJson(FOLDER_PW_FILE, fraw);
  const sraw = readJson(SESSION_PW_FILE, {});
  ch = false;
  for (const [k, v] of Object.entries(sec)) {
    if (!k.startsWith(SPW_KEY)) continue;
    const id = k.slice(SPW_KEY.length);
    const l = plainPwList(v);
    if (!l.length) continue;
    const cur = decodePwList(sraw[id]).map(x => ({ name: x.name, password: x.password }));
    if (!eq(cur, l)) { sraw[id] = l.map(x => ({ name: x.name, value: encLocal(x.password) })); ch = true; }
  }
  for (const id of Object.keys(sraw)) if (sec[SPW_KEY + id] === undefined && (tomb[SPW_KEY + id] || !ids.has(id))) { delete sraw[id]; ch = true; }
  if (ch) writeJson(SESSION_PW_FILE, sraw);
}
let pushTimer = null;
function schedulePush() {
  clearTimeout(pushTimer);
  pushTimer = setTimeout(() => { pushLocalPasswords().catch(() => {}); }, 400);
  if (pushTimer.unref) pushTimer.unref();
}
/** Netzordner geändert → lokale Kopien nachführen, fehlende eigene Einträge wieder hochladen */
function onSharedChanged() {
  try { mirrorTeamSecrets(); } catch (_) {}
  if (teamOn()) schedulePush();
}

function teamPass(ls = localSettings()) { try { return ls.sharedTeamPassEnc ? decLocal(ls.sharedTeamPassEnc) : ''; } catch (_) { return ''; } }

// ---------- lokaler Modus ----------
function localGetSessions() { return readJson('sessions.json', []).map(dec); }
function localSaveSessions(list, protect = new Set()) {
  writeJson('sessions.json', (Array.isArray(list) ? list : []).map(s => {
    if (!s) return s;
    const { passwordLocked, ...base } = s;
    if (!base.password) { if (!base.passwordEnc) delete base.passwordEnc; return base; }
    const { password, passwordEnc, ...rest } = base;
    return { ...rest, ...enc(password, protect.has(s.id)) };
  }));
}

// ---------- Sessions ----------
function getSessions({ trackView = false } = {}) {
  if (!active()) return localGetSessions();
  const pw = readJson('passwords.json', {});
  const sec = shared.local.secrets || {};
  if (trackView) { view.sessions = clone(shared.local.sessions); view.secrets = clone(shared.local.secrets); view.blind = vault.locked; }
  const team = teamOn();
  const tomb = tombOf(sec);
  return shared.local.sessions.map(s => {
    // mit Team-Passphrase gilt das Passwortfach (auf allen Rechnern derselbe Stand), die lokale Kopie nur ergänzend
    if (team && typeof sec[s.id] === 'string' && sec[s.id]) return { ...s, password: sec[s.id] };
    if (team && tomb[s.id]) return { ...s };
    if (pw[s.id]) { const d = dec({ ...s, ...pw[s.id] }); if (!d.passwordLocked || !sec[s.id]) return d; }
    if (sec[s.id]) return { ...s, password: sec[s.id] };
    return { ...s };
  });
}

function baseFor(fromView, v = view) {
  const L = shared.local;
  if (!fromView) return clone(L);
  return { sessions: v.sessions || L.sessions, settings: v.settings || L.settings, secrets: v.secrets === null ? L.secrets : v.secrets };
}
async function commitShared(ours, base, fromView) {
  const r = await shared.commit(ours, base);
  if (fromView) {
    // eigene Änderung ist im Fenster schon sichtbar; kamen beim Zusammenführen fremde Änderungen hinzu → neu laden lassen
    const mine = { sessions: ours.sessions, settings: ours.settings };
    const now = { sessions: r.state.sessions, settings: r.state.settings };
    if (!eq(mine, now)) notifyFn('changed', { merged: true, silent: true });
  }
  return { ok: r.ok, pending: !!r.pending, error: r.error || '' };
}

async function saveSessions(list, { fromView = false, protect = new Set() } = {}) {
  list = Array.isArray(list) ? list.filter(Boolean) : [];
  // neue oder geänderte Passwörter nur mit Masterpasswort
  let master = { ok: true, asked: false }, skipped = 0;
  const seen = { ...view, blind: fromView ? view.blind : vault.locked };
  if (!vault.unlocked) {
    const cur = new Map(getSessions().map(s => [s.id, s]));
    const isNew = (s) => s.password && (cur.get(s.id) || {}).password !== s.password;
    if (list.some(isNew)) master = await needMaster('save');
    if (!master.ok) {
      list = list.map((s) => {
        if (!isNew(s)) return s;
        skipped++;
        const { password, passwordEnc, passwordLocked, ...rest } = s;
        const old = cur.get(s.id) || {};
        for (const k of ['password', 'passwordEnc', 'passwordLocked']) if (old[k] !== undefined) rest[k] = old[k];
        return rest;
      });
    }
  }
  const done = (r) => { if (master.asked) reloadWindow(); return skipped ? { ...r, passwordsSkipped: skipped } : r; };
  if (!active()) { localSaveSessions(list, protect); return done({ ok: true }); }
  const b = baseFor(fromView, seen);
  const pw = readJson('passwords.json', {});
  const team = shared.teamSecrets && b.secrets !== null;
  let secrets = b.secrets === null ? null : { ...(b.secrets || {}) };
  const ids = new Set(list.map(s => s.id));
  const set = {}, del = [];
  for (const s of list) {
    if (s.password) {
      pw[s.id] = enc(s.password, protect.has(s.id));
      if (team && secrets[s.id] !== s.password) set[s.id] = s.password;
    }
    else if (!s.passwordLocked) { delete pw[s.id]; if (team && secrets[s.id] !== undefined && !seen.blind) del.push(s.id); } // gelöscht → Löschvermerk
  }
  for (const id of Object.keys(pw)) if (!ids.has(id)) delete pw[id];
  if (secrets) {
    if (team) secrets = applySecretChanges(secrets, set, del);
    // gelöschte Sessions: Passwort und weitere Passwörter entfernen; Ordner-Passwörter und Löschvermerke bleiben
    for (const k of Object.keys(secrets)) {
      if (k.startsWith(SPW_KEY)) { if (!ids.has(k.slice(SPW_KEY.length))) delete secrets[k]; }
      else if (!isSpecialKey(k) && !ids.has(k)) delete secrets[k];
    }
  }
  writeJson('passwords.json', pw);
  const ours = { sessions: list.map(stripPw), settings: b.settings, secrets };
  const r = await commitShared(ours, b, fromView);
  if (fromView) { view.sessions = clone(shared.local.sessions); view.secrets = clone(shared.local.secrets); }
  return done(r);
}

async function deleteSessionFolder(folder, confirmedIds, confirmedFolders) {
  const root = cleanFolder(folder);
  if (!root || root === 'Sessions' || !Array.isArray(confirmedIds) || !Array.isArray(confirmedFolders)) return { ok: false };
  const network = active();
  const base = network ? clone(shared.local) : null;
  const sessions = network ? base.sessions : readJson('sessions.json', []);
  const settings = network ? base.settings : localSettingsRaw();
  const folders = settings.sessionFolders || [];
  const removedSessions = sessions.filter(s => s && insideFolder(s.folder, root));
  const removedFolders = folders.filter(f => insideFolder(f, root));
  const ids = new Set(confirmedIds);
  const paths = new Set(confirmedFolders);
  if (removedSessions.some(s => !ids.has(s.id)) || removedFolders.some(f => !paths.has(cleanFolder(f)))) return { ok: false, changed: true };

  const keepSessions = sessions.filter(s => !s || !insideFolder(s.folder, root));
  const keepSettings = { ...settings, sessionFolders: folders.filter(f => !insideFolder(f, root)) };
  const removedIds = new Set(removedSessions.map(s => s.id));
  const withoutRemovedIds = map => Object.fromEntries(Object.entries(map).filter(([id]) => !removedIds.has(id) && !(id.startsWith(SPW_KEY) && removedIds.has(id.slice(SPW_KEY.length)))));
  let result = { ok: true };
  if (network) {
    const secrets = base.secrets === null ? null : withoutRemovedIds(base.secrets || {});
    result = await commitShared({ sessions: keepSessions, settings: keepSettings, secrets }, base, false);
    if (!result.ok && !result.pending) return result;
    const current = new Set(shared.local.sessions.map(s => s.id));
    for (const id of removedIds) if (current.has(id)) removedIds.delete(id);
    const localPasswords = readJson('passwords.json', {});
    if (Object.keys(localPasswords).some(id => removedIds.has(id))) writeJson('passwords.json', withoutRemovedIds(localPasswords));
  } else {
    if (removedSessions.length) writeJson('sessions.json', keepSessions);
    if (removedFolders.length) writeJson('settings.json', keepSettings);
  }
  const remaining = getSessions({ trackView: true });
  const effective = getSettings({ trackView: true });
  const folderStillExists = remaining.some(s => s && insideFolder(s.folder, root)) || (effective.sessionFolders || []).some(f => insideFolder(f, root));
  if (!folderStillExists) {
    const passwords = readJson(FOLDER_PW_FILE, {});
    const keep = Object.entries(passwords).filter(([f]) => !insideFolder(f, root));
    if (keep.length !== Object.keys(passwords).length) writeJson(FOLDER_PW_FILE, Object.fromEntries(keep));
    const sec = teamSecretsNow();
    if (sec) await commitSecrets({}, Object.keys(sec).filter(k => k.startsWith(FOLDER_KEY) && insideFolder(k.slice(FOLDER_KEY.length), root)));
  }
  if (removedIds.size) {
    const sp = readJson(SESSION_PW_FILE, {});
    if (Object.keys(sp).some(id => removedIds.has(id))) writeJson(SESSION_PW_FILE, Object.fromEntries(Object.entries(sp).filter(([id]) => !removedIds.has(id))));
  }
  return { ...result, folderStillExists, sessions: remaining, settings: effective, folderPasswords: getFolderPasswords({ trackView: true }) };
}

// ---------- Einstellungen ----------
function getSettings({ trackView = false } = {}) {
  const ls = localSettings();
  const out = { ...ls };
  if (active()) {
    const sh = shared.local.settings || {};
    for (const k of ALWAYS_SHARED) { if (sh[k] !== undefined) out[k] = sh[k]; else delete out[k]; }
    for (const k of Object.keys(sh)) if (isSharedKey(k, ls)) out[k] = sh[k];
    if (trackView) view.settings = clone(sh);
  }
  delete out.sharedTeamPassEnc;
  out.sharedTeamPass = !!ls.sharedTeamPassEnc;
  return out;
}

async function saveSettings(s, { patch = null, fromView = false } = {}) {
  const ls = localSettings();
  const loc = { ...DEFAULT_SETTINGS, ...s };
  // Netzwerk-Optionen werden nur über die eigenen Funktionen geändert
  for (const k of ['sharedDir', 'sharedAllSettings', 'sharedTeamPassEnc']) { if (ls[k] !== undefined) loc[k] = ls[k]; else delete loc[k]; }
  delete loc.sharedTeamPass;
  if (active()) for (const k of Object.keys(loc)) if (isSharedKey(k, ls)) { if (ls[k] !== undefined) loc[k] = ls[k]; else delete loc[k]; }
  writeJson('settings.json', loc);
  if (!active()) return { ok: true };
  const src = patch || s;
  const cur = getSettings();
  const changes = {};
  for (const k of Object.keys(src)) if (isSharedKey(k, ls) && !eq(src[k], cur[k])) changes[k] = clone(src[k]);
  if (!Object.keys(changes).length) return { ok: true };
  const b = baseFor(fromView);
  const ours = { sessions: b.sessions, settings: { ...b.settings, ...changes }, secrets: b.secrets };
  const r = await commitShared(ours, b, fromView);
  if (fromView) view.settings = clone(shared.local.settings);
  return r;
}

// ---------- Netzlaufwerk verwalten ----------
function initShared(notify, appVersion) {
  captureStartMeta();
  notifyFn = notify || (() => {});
  shared = new SharedConfig({
    localDir: dir(), appVersion, encLocal, decLocal,
    encrypt: configIO.encryptSecrets, decrypt: configIO.decryptSecrets,
    notify: (type, payload) => { if (type === 'changed') onSharedChanged(); notifyFn(type, payload); }
  });
  const ls = localSettings();
  if (ls.sharedDir) {
    const p = shared.start(ls.sharedDir, teamPass(ls), { secretsLocked: vault.locked });
    try { mirrorTeamSecrets(); } catch (_) {} // Stand aus dem lokalen Cache
    p.then(() => onSharedChanged()).catch(() => {});
  }
}

// ---------- Masterpasswort verwalten ----------
async function requireMaster() {
  const m = await needMaster('save');
  if (!m.ok) throw new Error('Dafür wird das Masterpasswort benötigt.');
  return m;
}
/** alle lokal gespeicherten Passwörter durchgehen: fn(Wert, safeStorage-Format ohne Kennung) → neuer Wert, null = entfernen */
function rewriteStored(fn) {
  const file = (name, fallback, edit) => {
    const data = readJson(name, fallback);
    const before = JSON.stringify(data);
    edit(data);
    if (JSON.stringify(data) !== before) writeJson(name, data);
  };
  const entry = (o) => { // { passwordEnc } bzw. { password } (ohne Schlüsselbund)
    if (!o || typeof o !== 'object') return;
    const old = o.passwordEnc ? o.passwordEnc : (o.password ? 'raw:' + Buffer.from(o.password, 'utf8').toString('base64') : null);
    if (!old) return;
    const v = fn(old.startsWith('raw:') || isSealed(old) ? old : 'enc:' + old, true);
    if (v === undefined) return;
    delete o.password; delete o.passwordEnc;
    if (v !== null) o.passwordEnc = v;
  };
  const prop = (o, k) => { if (!o || typeof o[k] !== 'string') return; const v = fn(o[k]); if (v === null) delete o[k]; else if (v !== undefined) o[k] = v; };
  file('sessions.json', [], (l) => { if (Array.isArray(l)) l.forEach(entry); });
  file('passwords.json', {}, (m) => { for (const k of Object.keys(m)) { entry(m[k]); if (!m[k] || !m[k].passwordEnc) delete m[k]; } });
  file(FOLDER_PW_FILE, {}, (m) => { for (const k of Object.keys(m)) prop(m, k); });
  file(SESSION_PW_FILE, {}, (m) => {
    for (const k of Object.keys(m)) { if (!Array.isArray(m[k])) continue; m[k].forEach(x => prop(x, 'value')); m[k] = m[k].filter(x => x && x.value); if (!m[k].length) delete m[k]; }
  });
  file('settings.json', {}, (s) => {
    prop(s, 'sharedTeamPassEnc');
    for (const c of Object.values(s.servers || {})) prop(c, 'passwordEnc');
  });
}
/** Einträge aus älteren Versionen mit dem Masterpasswort verschlüsseln; nicht lesbare bleiben unverändert */
function sealStored() {
  rewriteStored((v) => { if (isSealed(v)) return undefined; try { return vault.seal(decLocal(v)); } catch (_) { return undefined; } });
}
/** Gibt es lokal gespeicherte Passwörter? */
function hasStored() {
  let n = 0;
  const any = (o) => o && (o.passwordEnc || o.password);
  n += (readJson('sessions.json', []) || []).filter(any).length + Object.values(readJson('passwords.json', {})).filter(any).length;
  n += Object.keys(readJson(FOLDER_PW_FILE, {})).length + Object.keys(readJson(SESSION_PW_FILE, {})).length;
  const s = localSettingsRaw();
  return !!(n || s.sharedTeamPassEnc || Object.values(s.servers || {}).some(c => c && c.passwordEnc));
}
function masterStatus() {
  const t = Number(localSettings().masterTimeout);
  return { configured: vault.configured, unlocked: vault.unlocked, locked: vault.locked, stored: hasStored(),
    lockedFolders: vault.locked ? Object.keys(readJson(FOLDER_PW_FILE, {})) : [], // Ordner mit gesperrtem Standard-Passwort
    timeout: Number.isFinite(t) && t >= 1 ? Math.min(3600, Math.round(t)) : DEFAULT_SETTINGS.masterTimeout };
}
/** Netzwerk-Konfiguration mit dem neuen Zustand (gesperrt/entsperrt) neu starten; zuerst zählt der lokale Cache */
function restartShared() {
  const ls = localSettings();
  if (!shared || !ls.sharedDir) return;
  const pass = teamPass(ls);
  const p = shared.start(ls.sharedDir, pass, { secretsLocked: vault.locked });
  view.secrets = null;
  try { mirrorTeamSecrets(); } catch (_) {}
  p.then(() => shared.serial(async () => {
    const F = await shared.readFile();
    if (F && !shared.pending && shared.passphrase === pass) shared.adopt(F);
  })).catch(() => {}).then(() => { onSharedChanged(); reloadWindow(); });
}
function afterUnlock() {
  sealStored();
  restartShared();
  if (!asking) reloadWindow(); // sonst meldet sich der Speichervorgang, der gefragt hat
}
const wrongMaster = { ok: false, error: 'Das Masterpasswort ist falsch.' };
async function masterSetup(pw) { await vault.setup(pw); if (active()) shared.saveCache(); afterUnlock(); return { ok: true }; }
async function masterUnlock(pw) {
  if (vault.unlocked) return { ok: true };
  if (!(await vault.unlock(pw))) return wrongMaster;
  afterUnlock();
  return { ok: true };
}
async function masterChange(oldPw, newPw) { return (await vault.change(oldPw, newPw)) ? { ok: true } : wrongMaster; }
async function masterLock() {
  if (!vault.unlocked) return { ok: true };
  if (active()) await shared.serial(async () => { shared.saveCache(); });
  vault.lock();
  restartShared();
  reloadWindow();
  return { ok: true };
}
/** Masterpasswort vergessen: alle damit verschlüsselten Passwörter löschen */
async function masterReset() {
  vault.remove();
  rewriteStored((v) => (isSealed(v) ? null : undefined));
  if (active()) { shared.secretsLocked = true; shared.rawSecrets = {}; shared.saveCache(); }
  restartShared();
  reloadWindow();
  return { ok: true };
}
const setMasterPrompt = (fn) => { masterPrompt = fn; };
/** Passwort eines Servers (TFTP/FTP/HTTP/SFTP) lesen bzw. für die Einstellungen verschlüsseln (undefined = nicht gespeichert) */
async function openServerPassword(value) {
  if (vault.locked) { const m = await needMaster('server'); if (m.asked) reloadWindow(); }
  try { return decLocal(value); } catch (_) { return ''; }
}
async function sealServerPassword(password, savedValue) {
  if (!vault.unlocked && savedValue) { try { if (decLocal(savedValue) === password) return savedValue; } catch (_) {} }
  const m = await needMaster('save');
  if (m.asked) setTimeout(reloadWindow, 300); // erst nach dem Speichern der Einstellungen
  return m.ok ? vault.seal(password) : undefined;
}

async function sharedStatus() {
  const ls = localSettings();
  const st = { ...(shared ? shared.status() : { enabled: false }), allSettings: !!ls.sharedAllSettings, teamPassSet: !!ls.sharedTeamPassEnc };
  const keep = active() ? (shared.local.settings || {}).configBackupKeep : undefined;
  st.backupKeep = Number.isFinite(Number(keep)) && keep !== undefined && keep !== null && keep !== '' ? Number(keep) : DEFAULT_BACKUP_KEEP;
  st.backups = active() ? await shared.listBackups() : [];
  st.backupDir = active() ? shared.backupDir : '';
  return st;
}
const sharedProbe = (d) => shared.probe(d);

function sharedPart(ls, allSettings) {
  const flags = { ...ls, sharedAllSettings: allSettings };
  const out = {};
  for (const k of Object.keys(ls)) if (ls[k] !== undefined && isSharedKey(k, flags)) out[k] = clone(ls[k]);
  return out;
}

/**
 * Lokale Passwörter, die ins Team-Passwortfach gehören (nur bei gesetzter Team-Passphrase): Session-, Ordner- und
 * weitere Passwörter, die dort fehlen und keinen Löschvermerk haben.
 */
async function pushLocalPasswords() {
  if (!teamOn()) return;
  const sec = shared.local.secrets;
  const tomb = tombOf(sec);
  const ids = new Set(shared.local.sessions.map(s => s.id));
  const set = {};
  const pw = readJson('passwords.json', {});
  for (const id of ids) {
    if (sec[id] !== undefined || tomb[id] || !pw[id]) continue;
    const d = dec({ ...pw[id] });
    if (d.password) set[id] = d.password;
  }
  // Ordner-Passwörter nur für Ordner, die es in der gemeinsamen Konfiguration gibt
  const folders = [...((shared.local.settings || {}).sessionFolders || []), ...shared.local.sessions.map(s => s.folder)].filter(Boolean);
  for (const [f, v] of Object.entries(localFolderPasswords())) {
    if (sec[FOLDER_KEY + f] === undefined && !tomb[FOLDER_KEY + f] && folders.some(x => insideFolder(x, f))) set[FOLDER_KEY + f] = v;
  }
  for (const [id, list] of Object.entries(localSessionPasswords())) {
    const l = plainPwList(list.filter(x => !x.locked));
    if (ids.has(id) && l.length && sec[SPW_KEY + id] === undefined && !tomb[SPW_KEY + id]) set[SPW_KEY + id] = l;
  }
  if (Object.keys(set).length) await commitSecrets(set, []);
}

async function setBackupKeep(n) {
  if (!active() || n === undefined || n === null || n === '') return;
  const v = Math.max(0, Math.min(500, Math.floor(Number(n))));
  if (!Number.isFinite(v) || (shared.local.settings || {}).configBackupKeep === v) return;
  await shared.commit({ ...shared.local, settings: { ...shared.local.settings, configBackupKeep: v } });
}

async function sharedEnable({ dir: d, mode = 'merge', allSettings = false, teamPass: tp = '', backupKeep }) {
  if (!d) throw new Error('Kein Ordner gewählt');
  if (tp) await requireMaster();
  if (active()) await sharedDisable();
  const ls = localSettings();
  const sessions = localGetSessions();
  const pw = {};
  for (const s of sessions) if (s.password) pw[s.id] = enc(s.password); else if (s.passwordEnc) pw[s.id] = { passwordEnc: s.passwordEnc };
  writeJson('passwords.json', pw);
  const secrets = {};
  if (tp) for (const s of sessions) if (s.password) secrets[s.id] = s.password;
  const state = { sessions: sessions.map(stripPw), settings: sharedPart(ls, allSettings), secrets };
  try { await shared.enable(d, mode, state, tp); }
  catch (e) { shared.stop(); throw e; }
  writeJson('settings.json', { ...localSettingsRaw(), sharedDir: d, sharedAllSettings: !!allSettings, sharedTeamPassEnc: tp ? encLocal(tp) : undefined });
  await afterOptionChange(allSettings, ls);
  await setBackupKeep(backupKeep);
  return sharedStatus();
}

/** Eigene Farbschemas: Einträge aus extra ergänzen, gleiche (id) ersetzen */
function mergeThemes(list, extra) {
  const ok = (l) => (Array.isArray(l) ? l : []).filter(t => t && typeof t === 'object' && t.id);
  const add = new Map(ok(extra).map(t => [t.id, t]));
  const out = ok(list).map(t => { const n = add.get(t.id) || t; add.delete(t.id); return n; });
  return [...out, ...add.values()];
}

async function afterOptionChange(allSettings, ls) {
  if (allSettings) { // fehlende allgemeine Einstellungen einmalig hochladen
    const sh = shared.local.settings || {};
    const add = {};
    for (const [k, v] of Object.entries(sharedPart(ls, true))) if (sh[k] === undefined && !ALWAYS_SHARED.includes(k)) add[k] = v;
    if (Object.keys(add).length) await shared.commit({ ...shared.local, settings: { ...sh, ...add } });
  }
  try { mirrorTeamSecrets(); } catch (_) {}
  await pushLocalPasswords();
}

async function sharedUpdate({ allSettings, teamPass: tp, backupKeep } = {}) {
  if (!active()) throw new Error('Netzwerk-Konfiguration ist nicht aktiv');
  const raw = localSettingsRaw();
  if (tp && (await requireMaster()).asked) Object.assign(raw, localSettingsRaw());
  const before = localSettings();
  if (allSettings !== undefined) raw.sharedAllSettings = !!allSettings;
  if (tp !== undefined) {
    if (tp) raw.sharedTeamPassEnc = encLocal(tp); else delete raw.sharedTeamPassEnc;
    shared.passphrase = tp || '';
    shared.secretsLocked = false; shared.rawSecrets = {};
    await shared.serial(async () => { // Datei mit neuer Passphrase neu lesen
      const F = await shared.readFile();
      if (F && !shared.pending) shared.adopt(F);
    });
  }
  writeJson('settings.json', raw);
  const nowAll = !!raw.sharedAllSettings && !before.sharedAllSettings;
  // eigene Farbschemas dieses Rechners in die gemeinsamen aufnehmen, sonst wären sie ab jetzt verdeckt
  const sharedThemes = (shared.local.settings || {}).customThemes;
  if (nowAll && sharedThemes && before.customThemes) {
    const customThemes = clone(mergeThemes(before.customThemes, sharedThemes));
    if (!eq(customThemes, sharedThemes)) await shared.commit({ ...shared.local, settings: { ...shared.local.settings, customThemes } });
  }
  await afterOptionChange(nowAll, before);
  await setBackupKeep(backupKeep);
  notifyFn('changed', { silent: true });
  return sharedStatus();
}

/** Trennen: aktueller gemeinsamer Stand wird als lokale Konfiguration übernommen. */
async function sharedDisable() {
  if (!active()) return sharedStatus();
  if (localSettingsRaw().sharedTeamPassEnc && vault.locked) await requireMaster(); // sonst gingen Passwörter verloren, die nur im Netzordner stehen
  try { mirrorTeamSecrets(); } catch (_) {} // Ordner- und Makro-Passwörter aus dem Netzordner bleiben lokal erhalten
  const sess = getSessions();
  const eff = getSettings();
  shared.stop();
  localSaveSessions(sess);
  const raw = { ...localSettingsRaw() };
  for (const k of Object.keys(eff)) if (!LOCAL_ONLY.has(k)) raw[k] = eff[k];
  for (const k of ALWAYS_SHARED) if (eff[k] === undefined) delete raw[k];
  delete raw.sharedDir; delete raw.sharedAllSettings; delete raw.sharedTeamPassEnc; delete raw.sharedTeamPass;
  writeJson('settings.json', raw);
  try { fs.unlinkSync(path.join(dir(), 'passwords.json')); } catch (_) {}
  view.sessions = view.settings = view.secrets = null;
  return sharedStatus();
}

async function sharedSyncNow() { if (active()) { shared.lastRead = 0; await shared.poll(); } return sharedStatus(); }

module.exports = {
  getSessions, saveSessions, getSettings, saveSettings, mergeThemes, deleteSessionFolder,
  initShared, versionInfo, appVersion, captureStartMeta, sharedStatus, sharedProbe, sharedEnable, sharedUpdate, sharedDisable, sharedSyncNow,
  masterStatus, masterSetup, masterUnlock, masterChange, masterLock, masterReset, setMasterPrompt, needMaster, openServerPassword, sealServerPassword,
  ALWAYS_SHARED, LOCAL_ONLY, encLocal, decLocal, getFolderPasswords, saveFolderPasswords, getSessionPasswords, saveSessionPasswords
};
