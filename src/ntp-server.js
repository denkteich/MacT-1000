'use strict';
/**
 * Einfacher NTP-/SNTP-Server (RFC 5905 / RFC 4330) über UDP.
 * Beantwortet Client-Anfragen (Mode 3) mit der Systemzeit dieses Rechners.
 * Gedacht für Labor und isolierte Netze: Switches, Router, Kameras, Telefone ohne Internetzugang.
 */
const dgram = require('dgram');
const { performance } = require('perf_hooks');
const { BaseServer, checkPort, bindError } = require('./srv-common');

const NTP_EPOCH = 2208988800; // Sekunden 1900 → 1970

/** aktuelle Zeit in ms (Unix), feiner aufgelöst als Date.now() */
function nowMs() { return performance.timeOrigin + performance.now(); }

/** Unix-ms als 64-Bit-NTP-Zeitstempel in buf ab off schreiben */
function writeTs(buf, off, ms) {
  const sec = Math.floor(ms / 1000);
  const frac = Math.floor(((ms - sec * 1000) / 1000) * 0x100000000);
  buf.writeUInt32BE((sec + NTP_EPOCH) >>> 0, off);
  buf.writeUInt32BE(Math.min(frac, 0xffffffff) >>> 0, off + 4);
}

/**
 * Antwortpaket auf eine Client-Anfrage bauen (null = nicht beantworten).
 * recvMs/sendMs: Empfangs-/Sendezeit, stratum: angegebene Stratum-Stufe.
 */
function buildResponse(req, recvMs, sendMs, { stratum = 3, refId = 'LOCL' } = {}) {
  if (!req || req.length < 48) return null;
  const vn = (req[0] >> 3) & 7, mode = req[0] & 7;
  if (mode !== 3 || vn < 1 || vn > 4) return null;
  const res = Buffer.alloc(48);
  res[0] = (0 << 6) | (vn << 3) | 4; // LI 0, Version wie Client, Mode 4 (Server)
  res[1] = Math.max(1, Math.min(15, Number(stratum) || 3));
  res[2] = req[2] || 6; // Poll-Intervall des Clients übernehmen
  res.writeInt8(-20, 3); // Genauigkeit ≈ 1 µs
  res.writeUInt32BE(0, 4); // Root Delay
  res.writeUInt32BE(0x00000290, 8); // Root Dispersion ≈ 10 ms
  Buffer.from(String(refId || 'LOCL').padEnd(4, '\0').slice(0, 4), 'ascii').copy(res, 12);
  writeTs(res, 16, recvMs - 16000); // Referenzzeit: letzte „Synchronisation“
  req.copy(res, 24, 40, 48); // Origin = Transmit-Zeit des Clients
  writeTs(res, 32, recvMs);
  writeTs(res, 40, sendMs);
  return res;
}

class NtpServer extends BaseServer {
  constructor() { super('ntp'); this.defaultPort = 123; this.sock = null; this.count = 0; this.lastLog = new Map(); }
  get running() { return !!this.sock; }

  async start(o = {}) {
    await this.stop();
    const port = checkPort(o.port || 123);
    const host = String(o.host || '0.0.0.0').trim() || '0.0.0.0';
    const stratum = Math.max(1, Math.min(15, parseInt((o.extra || {}).stratum, 10) || 3));
    this.opts = { ...o, port, host, extra: { stratum } };
    this.rootDir = '';
    this.count = 0;
    this.lastLog.clear();
    const sock = dgram.createSocket(host.includes(':') ? 'udp6' : 'udp4');
    try {
      await new Promise((res, rej) => { sock.once('error', rej); sock.bind(port, host, () => { sock.removeListener('error', rej); res(); }); });
    } catch (e) { try { sock.close(); } catch (_) {} throw bindError(e, port, host, 'NTP'); }
    sock.on('message', (m, ri) => this.onRequest(m, ri));
    sock.on('error', (e) => this.emit('status', { ...this.status(), error: e.message }));
    this.sock = sock;
    this.emit('status', this.status());
    return this.status();
  }

  onRequest(msg, ri) {
    const recv = nowMs();
    const res = buildResponse(msg, recv, nowMs(), { stratum: this.opts.extra.stratum });
    if (!res) return;
    writeTs(res, 40, nowMs()); // Sendezeit so spät wie möglich
    this.sock.send(res, ri.port, ri.address);
    this.count++;
    // Protokoll: pro Absender höchstens alle 60 s ein Eintrag (Clients fragen oft im Sekundentakt)
    const peer = String(ri.address).replace(/^::ffff:/, '');
    const last = this.lastLog.get(peer) || 0;
    if (Date.now() - last > 60000) {
      this.lastLog.set(peer, Date.now());
      this.event({ kind: 'ntp', peer: `${peer}:${ri.port}`, file: `Zeitanfrage von ${peer}`, detail: `NTPv${(msg[0] >> 3) & 7}` });
    }
  }

  async stop() {
    const s = this.sock;
    this.sock = null;
    if (s) { await new Promise(r => { try { s.close(r); } catch (_) { r(); } }); this.emit('status', this.status()); }
    return this.status();
  }

  status() {
    const o = this.opts || {};
    return { ...this.baseStatus(), extra: o.extra || { stratum: 3 }, requests: this.count };
  }
}

module.exports = { NtpServer, buildResponse, writeTs, NTP_EPOCH };
