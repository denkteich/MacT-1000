'use strict';
/**
 * Syslog-Server (RFC 3164 / RFC 5424) über UDP und optional TCP (RFC 6587: Zeilen- oder Längen-Framing).
 * Empfangene Meldungen werden in eine Datei im gewählten Verzeichnis geschrieben
 * (syslog.log bzw. je Absender <ip>.log) und im Protokoll der Seitenleiste angezeigt.
 */
const dgram = require('dgram');
const net = require('net');
const fs = require('fs');
const path = require('path');
const { BaseServer, checkPort, checkRoot, bindError } = require('./srv-common');

const SEVERITY = ['emerg', 'alert', 'crit', 'err', 'warning', 'notice', 'info', 'debug'];
const FACILITY = ['kern', 'user', 'mail', 'daemon', 'auth', 'syslog', 'lpr', 'news', 'uucp', 'cron', 'authpriv', 'ftp', 'ntp', 'audit', 'alert', 'clock',
  'local0', 'local1', 'local2', 'local3', 'local4', 'local5', 'local6', 'local7'];

/** „<PRI>Text“ zerlegen → { facility, severity, text } */
function parseSyslog(raw) {
  const s = String(raw).replace(/[\r\n\0]+$/g, '');
  const m = /^<(\d{1,3})>(.*)$/s.exec(s);
  if (!m || Number(m[1]) > 191) return { facility: null, severity: null, text: s };
  const pri = Number(m[1]);
  return { facility: FACILITY[pri >> 3] || String(pri >> 3), severity: SEVERITY[pri & 7], sevNum: pri & 7, text: m[2] };
}

class SyslogServer extends BaseServer {
  constructor() { super('syslog'); this.defaultPort = 514; this.udp = null; this.tcp = null; this.streams = new Map(); this.sockets = new Set(); this.count = 0; }
  get running() { return !!(this.udp || this.tcp); }

  async start(o = {}) {
    await this.stop();
    const port = checkPort(o.port || 514);
    const host = String(o.host || '0.0.0.0').trim() || '0.0.0.0';
    const { root } = await checkRoot(o.root);
    const extra = o.extra || {};
    this.rootDir = root;
    this.opts = { ...o, port, host, extra: { perHost: !!extra.perHost, tcp: !!extra.tcp } };
    this.count = 0;
    const udp = dgram.createSocket(host.includes(':') ? 'udp6' : 'udp4');
    try {
      await new Promise((res, rej) => { udp.once('error', rej); udp.bind(port, host, () => { udp.removeListener('error', rej); res(); }); });
    } catch (e) { try { udp.close(); } catch (_) {} throw bindError(e, port, host, 'Syslog'); }
    udp.on('message', (m, ri) => this.receive(m.toString('utf8'), ri.address));
    udp.on('error', (e) => this.emit('status', { ...this.status(), error: e.message }));
    this.udp = udp;
    if (this.opts.extra.tcp) {
      const srv = net.createServer((sock) => this.onTcp(sock));
      try {
        await new Promise((res, rej) => { srv.once('error', rej); srv.listen(port, host, () => { srv.removeListener('error', rej); res(); }); });
      } catch (e) { await this.stop(); throw bindError(e, port, host, 'Syslog (TCP)'); }
      this.tcp = srv;
    }
    this.emit('status', this.status());
    return this.status();
  }

  onTcp(sock) {
    this.sockets.add(sock);
    const peer = String(sock.remoteAddress || '').replace(/^::ffff:/, '');
    let buf = '';
    sock.setEncoding('utf8');
    sock.on('data', (d) => {
      buf += d;
      for (;;) {
        // Längen-Framing: „123 <PRI>…“
        const m = /^(\d{1,5}) /.exec(buf);
        if (m) {
          const len = Number(m[1]), start = m[0].length;
          if (buf.length < start + len) break;
          this.receive(buf.slice(start, start + len), peer);
          buf = buf.slice(start + len);
          continue;
        }
        const nl = buf.search(/[\n\0]/);
        if (nl < 0) break;
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (line.trim()) this.receive(line, peer);
      }
      if (buf.length > 65536) buf = '';
    });
    sock.on('error', () => {});
    sock.on('close', () => this.sockets.delete(sock));
  }

  receive(raw, address) {
    const peer = String(address || '').replace(/^::ffff:/, '');
    const p = parseSyslog(raw);
    this.count++;
    const line = `${new Date().toISOString()} ${peer} ${p.facility ? p.facility + '.' + p.severity + ' ' : ''}${p.text}\n`;
    this.write(this.opts.extra.perHost ? `${peer.replace(/[^\w.-]+/g, '_')}.log` : 'syslog.log', line);
    this.event({ kind: 'msg', peer, file: p.text.trim() || '(leer)', detail: p.facility ? `${p.facility}.${p.severity}` : '', error: p.sevNum !== undefined && p.sevNum <= 3 ? `${p.facility}.${p.severity}` : '' });
  }

  write(name, line) {
    let st = this.streams.get(name);
    if (!st) {
      st = fs.createWriteStream(path.join(this.rootDir, name), { flags: 'a', mode: 0o644 });
      st.on('error', (e) => this.emit('status', { ...this.status(), error: `Protokolldatei ${name}: ${e.message}` }));
      this.streams.set(name, st);
    }
    st.write(line);
  }

  async stop() {
    const udp = this.udp, tcp = this.tcp;
    this.udp = null; this.tcp = null;
    if (udp) await new Promise(r => { try { udp.close(r); } catch (_) { r(); } });
    if (tcp) { for (const s of this.sockets) s.destroy(); this.sockets.clear(); await new Promise(r => tcp.close(() => r())); }
    for (const st of this.streams.values()) st.end();
    this.streams.clear();
    if (udp || tcp) this.emit('status', this.status());
    return this.status();
  }

  status() {
    const o = this.opts || {};
    return { ...this.baseStatus(), extra: o.extra || {}, received: this.count, file: this.rootDir ? path.join(this.rootDir, o.extra && o.extra.perHost ? '<absender>.log' : 'syslog.log') : '' };
  }
}

module.exports = { SyslogServer, parseSyslog };
