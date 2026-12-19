'use strict';
/**
 * Import von Verbindungen aus
 *  - mRemoteNG (confCons.xml): Ordner, SSH, Telnet, RAW, RDP; Passwörter werden mit dem Master-Passwort
 *    entschlüsselt (Standard „mR3m“; AES-GCM mit PBKDF2, ältere Dateien AES-CBC). Vererbung von
 *    Benutzer/Passwort/Domäne/Port/Protokoll aus Ordnern wird berücksichtigt; auch voll verschlüsselte Dateien.
 *  - RDP-Dateien (.rdp, mehrere auf einmal): Host, Port, Benutzer, Domäne, Gateway, Auflösung, Optionen.
 *    In .rdp-Dateien gespeicherte Passwörter (DPAPI) werden nicht übernommen.
 * Ergebnis wie sess-import.analyze: { recognized, sessions, skipped, encrypted, failed, unmatched }
 */
const crypto = require('node:crypto');
const path = require('node:path');

const MRNG_FOLDER = 'mremoteng_import';
const RDP_FOLDER = 'rdp_import';
const RESOLUTIONS = new Set(['1280x800', '1600x1000', '1920x1080', '2560x1440']);

const xmlDecode = (s) => String(s || '').replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (m, e) => {
  const k = e.toLowerCase();
  if (k === 'amp') return '&'; if (k === 'lt') return '<'; if (k === 'gt') return '>'; if (k === 'quot') return '"'; if (k === 'apos') return "'";
  const n = k.startsWith('#x') ? parseInt(k.slice(2), 16) : parseInt(k.slice(1), 10);
  return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : m;
});
function attrs(src) {
  const o = {};
  const re = /([A-Za-z_][\w:.-]*)\s*=\s*("([^"]*)"|'([^']*)')/g;
  let m;
  while ((m = re.exec(src))) o[m[1]] = xmlDecode(m[3] !== undefined ? m[3] : m[4]);
  return o;
}
const validHost = (h) => !!h && /^[\p{L}\p{N}_.:%[\]-]+$/u.test(h) && !h.startsWith('-');
const validName = (n) => !!n && !/\p{Cc}/u.test(n);
const truthy = (v) => /^true$/i.test(String(v || ''));

/* ---------- mRemoteNG-Verschlüsselung ---------- */
function decryptGcm(b64, pw, iterations) {
  const buf = Buffer.from(String(b64 || ''), 'base64');
  if (buf.length < 16 + 16 + 16) throw new Error('zu kurz');
  const salt = buf.subarray(0, 16), nonce = buf.subarray(16, 32);
  const tag = buf.subarray(buf.length - 16), body = buf.subarray(32, buf.length - 16);
  const key = crypto.pbkdf2Sync(Buffer.from(pw, 'utf8'), salt, iterations, 32, 'sha1');
  try {
    const d = crypto.createDecipheriv('aes-256-gcm', key, nonce, { authTagLength: 16 });
    d.setAAD(salt);
    d.setAuthTag(tag);
    return Buffer.concat([d.update(body), d.final()]).toString('utf8');
  } finally { key.fill(0); }
}
function decryptCbc(b64, pw) {
  // ältere mRemoteNG-Versionen: AES-128-CBC, Schlüssel = MD5(Passwort), IV = erste 16 Byte
  const buf = Buffer.from(String(b64 || ''), 'base64');
  if (buf.length < 32 || buf.length % 16) throw new Error('ungültig');
  const key = crypto.createHash('md5').update(pw, 'utf8').digest();
  const d = crypto.createDecipheriv('aes-128-cbc', key, buf.subarray(0, 16));
  return Buffer.concat([d.update(buf.subarray(16)), d.final()]).toString('utf8');
}
function makeDecryptor(root, pw) {
  const gcm = !/^cbc$/i.test(root.BlockCipherMode || '') && (root.BlockCipherMode || root.EncryptionEngine || Number(root.ConfVersion) >= 2.6);
  const iterations = Math.min(Math.max(Number(root.KdfIterations) || 1000, 1), 10000000);
  return (v) => {
    if (!v) return '';
    if (gcm) { try { return decryptGcm(v, pw, iterations); } catch (_) { /* evtl. älteres Format */ } }
    return decryptCbc(v, pw);
  };
}

/** mRemoteNG-Konfiguration (confCons.xml) auswerten */
function analyzeMremoteng(text, master = '') {
  const result = { recognized: false, sessions: [], skipped: 0, encrypted: 0, failed: false, unmatched: 0, masterNeeded: false };
  text = String(text || '').replace(/^\uFEFF/, '');
  const rootM = /<(?:[\w-]+:)?Connections\b([^>]*)>/i.exec(text);
  if (!rootM) return result;
  result.recognized = true;
  const root = attrs(rootM[1]);
  const pw = master || 'mR3m';
  const decrypt = makeDecryptor(root, pw);
  // Master-Passwort prüfen: „Protected“ lässt sich nur mit dem richtigen Passwort entschlüsseln
  let pwOk = true;
  if (root.Protected) {
    try { const p = decrypt(root.Protected); pwOk = /^ThisIs(Not)?Protected$/.test(p); } catch (_) { pwOk = false; }
  }
  let body = text.slice(rootM.index + rootM[0].length);
  if (truthy(root.FullFileEncryption)) {
    const enc = body.replace(/<\/(?:[\w-]+:)?Connections>[\s\S]*$/i, '').trim();
    if (!pwOk) { result.failed = true; result.masterNeeded = true; return result; }
    try { body = decrypt(enc); } catch (_) { result.failed = true; result.masterNeeded = true; return result; }
  }
  const stack = [{ folder: [MRNG_FOLDER], eff: {} }];
  const INHERIT = ['Username', 'Password', 'Domain', 'Port', 'Protocol', 'RDGatewayHostname', 'RDGatewayUsageMethod', 'UseConsoleSession', 'RedirectDiskDrives', 'RedirectSound', 'RedirectClipboard', 'Resolution'];
  const re = /<(\/?)Node\b([^>]*?)(\/?)>/gi;
  let m;
  while ((m = re.exec(body))) {
    if (m[1]) { if (stack.length > 1) stack.pop(); continue; }
    const a = attrs(m[2]);
    const parent = stack[stack.length - 1];
    const eff = {};
    for (const k of INHERIT) eff[k] = truthy(a['Inherit' + k]) ? parent.eff[k] : a[k];
    const isFolder = /^container$/i.test(a.Type || '');
    if (isFolder) {
      const name = String(a.Name || '').trim();
      const folder = validName(name) ? [...parent.folder, name.replace(/[\\/]+/g, '-')] : parent.folder;
      if (!m[3]) stack.push({ folder, eff });
      continue;
    }
    if (!m[3]) stack.push({ folder: parent.folder, eff }); // Verbindung mit Kind-Elementen (selten)
    const proto = String(eff.Protocol || '').toUpperCase();
    const type = proto === 'SSH1' || proto === 'SSH2' ? 'ssh' : proto === 'TELNET' || proto === 'RAW' ? 'telnet' : proto === 'RDP' ? 'rdp' : null;
    const host = String(a.Hostname || '').trim();
    const name = String(a.Name || '').trim();
    if (!type || !validHost(host) || !validName(name)) { result.skipped++; continue; }
    const s = { name, folder: parent.folder.join('/'), type, host };
    const port = Number(eff.Port);
    if (Number.isInteger(port) && port > 0 && port < 65536) s.port = port; else s.port = type === 'ssh' ? 22 : type === 'telnet' ? 23 : 3389;
    if (proto === 'RAW') s.rawMode = true;
    const user = String(eff.Username || '').trim();
    if (user && !/\p{Cc}/u.test(user) && !user.startsWith('-')) {
      if (type === 'rdp' && user.includes('\\')) { const i = user.indexOf('\\'); s.domain = user.slice(0, i); s.username = user.slice(i + 1); }
      else s.username = user;
    }
    if (type === 'rdp' && eff.Domain && !s.domain) s.domain = String(eff.Domain).trim();
    if (type === 'rdp') {
      if (eff.RDGatewayHostname && !/^never$/i.test(eff.RDGatewayUsageMethod || '')) s.gateway = String(eff.RDGatewayHostname).trim();
      if (truthy(eff.UseConsoleSession)) s.adminSession = true;
      if (truthy(eff.RedirectDiskDrives)) s.redirectDrives = true;
      if (/^BringToThisComputer$/i.test(eff.RedirectSound || '')) s.audio = true;
      if (eff.RedirectClipboard !== undefined && !truthy(eff.RedirectClipboard)) s.clipboard = false;
      const res = String(eff.Resolution || '');
      s.resolution = /fullscreen/i.test(res) ? 'fullscreen' : RESOLUTIONS.has(res.replace(/^Res/i, '').toLowerCase()) ? res.replace(/^Res/i, '').toLowerCase() : 'dynamic';
    }
    if (eff.Password) {
      result.encrypted++;
      if (pwOk) {
        try {
          const p = decrypt(eff.Password);
          if (p && !/\p{Cc}/u.test(p)) s.password = p; else if (!p) result.encrypted--;
        } catch (_) { result.unmatched++; }
      }
    }
    if (type === 'telnet' && (s.username || s.password)) s.autoLogin = true;
    result.sessions.push(s);
  }
  if (!pwOk && result.encrypted) { result.failed = !!master; result.masterNeeded = true; }
  return result;
}

/** Eine .rdp-Datei auswerten → Session oder null */
function parseRdpFile(text, fileName) {
  const v = {};
  for (const raw of String(text || '').replace(/^\uFEFF/, '').split(/\r\n|\r|\n/)) {
    const m = /^\s*([^:]+):([sib]):(.*)$/.exec(raw);
    if (m) v[m[1].trim().toLowerCase()] = m[3].trim();
  }
  let addr = v['full address'] || v['alternate full address'] || '';
  if (!addr) return null;
  let port = Number(v['server port']) || 3389;
  const pm = /^\[([^\]]+)\](?::(\d+))?$/.exec(addr) || /^([^:]+)(?::(\d+))?$/.exec(addr);
  if (pm) { addr = pm[1]; if (pm[2]) port = Number(pm[2]); }
  if (!validHost(addr) || !(port > 0 && port < 65536)) return null;
  const s = { name: path.basename(fileName || addr).replace(/\.rdp$/i, '') || addr, folder: RDP_FOLDER, type: 'rdp', host: addr, port };
  const user = v.username || '';
  if (user && !/\p{Cc}/u.test(user)) {
    const i = user.indexOf('\\');
    if (i > 0) { s.domain = user.slice(0, i); s.username = user.slice(i + 1); } else s.username = user;
  }
  if (v.domain && !s.domain) s.domain = v.domain;
  if (v.gatewayhostname && v.gatewayusagemethod !== '0' && v.gatewayusagemethod !== '4') s.gateway = v.gatewayhostname;
  if (v['screen mode id'] === '2') s.resolution = 'fullscreen';
  else if (v['dynamic resolution'] === '1') s.resolution = 'dynamic';
  else if (RESOLUTIONS.has(`${v.desktopwidth}x${v.desktopheight}`)) s.resolution = `${v.desktopwidth}x${v.desktopheight}`;
  else s.resolution = 'dynamic';
  if (v['use multimon'] === '1') s.multimon = true;
  if (v.redirectclipboard === '0') s.clipboard = false;
  if (v.audiomode === '0') s.audio = true;
  if (v.drivestoredirect) s.redirectDrives = true;
  if (v['administrative session'] === '1') s.adminSession = true;
  if (v['authentication level'] === '0') s.ignoreCert = true;
  return s;
}
/** Mehrere .rdp-Dateien: [{ name, text }] */
function analyzeRdpFiles(files) {
  const result = { recognized: false, sessions: [], skipped: 0, encrypted: 0, failed: false, unmatched: 0 };
  for (const f of files || []) {
    const s = parseRdpFile(f.text, f.name);
    if (s) { result.sessions.push(s); result.recognized = true; } else result.skipped++;
    if (/^password 51:b:/im.test(f.text || '')) result.encrypted++;
  }
  return result;
}

module.exports = { analyzeMremoteng, analyzeRdpFiles, parseRdpFile, decryptGcm, decryptCbc, MRNG_FOLDER, RDP_FOLDER };
