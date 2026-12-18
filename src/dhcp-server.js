'use strict';
/**
 * Kleiner DHCP-Server (RFC 2131/2132) für Labor und Erstinbetriebnahme:
 * vergibt Adressen aus einem Bereich, optional mit Gateway, DNS, Domäne und TFTP-Server/Bootdatei (Option 66/67).
 * Leases werden nur im Speicher gehalten. Antworten gehen als Broadcast hinaus (bzw. an den Relay-Agent).
 */
const dgram = require('dgram');
const { BaseServer, checkPort, bindError, localAddresses } = require('./srv-common');

const MAGIC = 0x63825363;
const T = { DISCOVER: 1, OFFER: 2, REQUEST: 3, DECLINE: 4, ACK: 5, NAK: 6, RELEASE: 7, INFORM: 8 };
const TYPE_NAME = Object.fromEntries(Object.entries(T).map(([k, v]) => [v, k]));
const OPT = { PAD: 0, MASK: 1, ROUTER: 3, DNS: 6, HOSTNAME: 12, DOMAIN: 15, BROADCAST: 28, REQ_IP: 50, LEASE: 51, MSG_TYPE: 53, SERVER_ID: 54, PARAMS: 55, T1: 58, T2: 59, CLIENT_ID: 61, TFTP: 66, BOOTFILE: 67, END: 255 };
const OFFER_HOLD_MS = 60000;

const ip2n = (s) => {
  const p = String(s || '').trim().split('.');
  if (p.length !== 4 || p.some(x => !/^\d{1,3}$/.test(x) || Number(x) > 255)) return null;
  return ((Number(p[0]) << 24) >>> 0) + (Number(p[1]) << 16) + (Number(p[2]) << 8) + Number(p[3]);
};
const n2ip = (n) => [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.');
const ipList = (s) => String(s || '').split(/[\s,;]+/).filter(Boolean);

/** DHCP-Paket zerlegen (null = kein gültiges BOOTP-Request-Paket) */
function parsePacket(b) {
  if (!b || b.length < 240 || b[0] !== 1 || b.readUInt32BE(236) !== MAGIC) return null;
  const hlen = Math.min(b[2], 16);
  const p = {
    op: b[0], htype: b[1], hlen, hops: b[3], xid: b.readUInt32BE(4), secs: b.readUInt16BE(8), flags: b.readUInt16BE(10),
    ciaddr: b.readUInt32BE(12), yiaddr: b.readUInt32BE(16), siaddr: b.readUInt32BE(20), giaddr: b.readUInt32BE(24),
    chaddr: b.subarray(28, 28 + 16), mac: [...b.subarray(28, 28 + hlen)].map(x => x.toString(16).padStart(2, '0')).join(':'),
    options: {}
  };
  let i = 240;
  while (i < b.length) {
    const code = b[i++];
    if (code === OPT.PAD) continue;
    if (code === OPT.END) break;
    if (i >= b.length) break;
    const len = b[i++];
    if (i + len > b.length) break;
    p.options[code] = b.subarray(i, i + len);
    i += len;
  }
  const t = p.options[OPT.MSG_TYPE];
  p.type = t && t.length ? t[0] : 0;
  const rq = p.options[OPT.REQ_IP];
  p.requested = rq && rq.length === 4 ? rq.readUInt32BE(0) : 0;
  const sid = p.options[OPT.SERVER_ID];
  p.serverId = sid && sid.length === 4 ? sid.readUInt32BE(0) : 0;
  const hn = p.options[OPT.HOSTNAME];
  p.hostname = hn ? hn.toString('utf8').replace(/[^\x20-\x7e]/g, '') : '';
  return p;
}

/** Antwortpaket bauen. opts: Liste [code, Buffer] */
function buildPacket(req, { type, yiaddr = 0, siaddr = 0, options = [], file = '' }) {
  const parts = [];
  const add = (code, buf) => { if (buf && buf.length <= 255) parts.push(Buffer.from([code, buf.length]), buf); };
  add(OPT.MSG_TYPE, Buffer.from([type]));
  for (const [c, v] of options) add(c, v);
  parts.push(Buffer.from([OPT.END]));
  const opts = Buffer.concat(parts);
  const b = Buffer.alloc(Math.max(300, 240 + opts.length));
  b[0] = 2; b[1] = req.htype; b[2] = req.hlen; b[3] = 0;
  b.writeUInt32BE(req.xid, 4);
  b.writeUInt16BE(0, 8);
  b.writeUInt16BE(req.flags & 0x8000, 10);
  b.writeUInt32BE(type === T.ACK && req.type === T.INFORM ? req.ciaddr : 0, 12);
  b.writeUInt32BE(yiaddr >>> 0, 16);
  b.writeUInt32BE(siaddr >>> 0, 20);
  b.writeUInt32BE(req.giaddr >>> 0, 24);
  req.chaddr.copy(b, 28, 0, 16);
  if (file) Buffer.from(String(file).slice(0, 127), 'utf8').copy(b, 108);
  b.writeUInt32BE(MAGIC, 236);
  opts.copy(b, 240);
  return b;
}

const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32BE(n >>> 0, 0); return b; };
const ips = (list) => Buffer.concat(list.map(ip => u32(ip2n(ip))).filter(Boolean));

/** Einstellungen prüfen und normalisieren (wirft bei Fehlern) */
function normalizeConfig(serverIp, extra = {}) {
  const srv = ip2n(serverIp);
  if (srv === null || serverIp === '0.0.0.0' || serverIp.startsWith('127.')) throw new Error('Bitte die Netzwerkadresse dieses Rechners wählen, über die der DHCP-Server Adressen vergibt');
  const mask = ip2n(extra.mask || '255.255.255.0');
  if (mask === null) throw new Error('Ungültige Subnetzmaske');
  const start = ip2n(extra.poolStart), end = ip2n(extra.poolEnd);
  if (start === null || end === null) throw new Error('Bitte Anfang und Ende des Adressbereichs angeben');
  if (end < start) throw new Error('Das Ende des Adressbereichs liegt vor dem Anfang');
  if (end - start > 4096) throw new Error('Adressbereich zu groß (höchstens 4096 Adressen)');
  const net = (srv & mask) >>> 0;
  if (((start & mask) >>> 0) !== net || ((end & mask) >>> 0) !== net) throw new Error(`Der Adressbereich liegt nicht im Netz von ${serverIp}/${n2ip(mask)}`);
  for (const r of [extra.router, ...ipList(extra.dns)]) if (r && ip2n(r) === null) throw new Error('Ungültige Adresse: ' + r);
  if (extra.tftpServer && /\s/.test(extra.tftpServer)) throw new Error('Ungültiger TFTP-Server');
  const lease = Math.max(60, Math.min(864000, parseInt(extra.leaseTime, 10) || 3600));
  return {
    serverIp, srv, mask, net, start, end, lease,
    router: String(extra.router || '').trim(), dns: ipList(extra.dns), domain: String(extra.domain || '').trim(),
    tftpServer: String(extra.tftpServer || '').trim(), bootFile: String(extra.bootFile || '').trim()
  };
}

class DhcpServer extends BaseServer {
  constructor() { super('dhcp'); this.defaultPort = 67; this.sock = null; this.sendSock = null; this.leases = new Map(); this.cfg = null; }
  get running() { return !!this.sock; }

  async start(o = {}) {
    await this.stop();
    const port = checkPort(o.port || 67);
    const host = String(o.host || '').trim();
    const extra = o.extra || {};
    const cfg = normalizeConfig(host, extra);
    if (!localAddresses().some(a => a.address === host)) throw new Error(`Adresse ${host} gibt es auf diesem Rechner nicht`);
    this.cfg = cfg;
    this.rootDir = '';
    this.opts = { ...o, port, host, extra: { poolStart: n2ip(cfg.start), poolEnd: n2ip(cfg.end), mask: n2ip(cfg.mask), router: cfg.router, dns: cfg.dns.join(', '), domain: cfg.domain, leaseTime: cfg.lease, tftpServer: cfg.tftpServer, bootFile: cfg.bootFile } };
    this.leases.clear();
    // Anfragen kommen als Broadcast → an 0.0.0.0 binden
    const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    try {
      await new Promise((res, rej) => { sock.once('error', rej); sock.bind(port, '0.0.0.0', () => { sock.removeListener('error', rej); res(); }); });
    } catch (e) { try { sock.close(); } catch (_) {} throw bindError(e, port, '0.0.0.0', 'DHCP'); }
    sock.setBroadcast(true);
    this.seen = new Map();
    const onMsg = (m, ri) => { try { this.onPacket(m, ri); } catch (e) { this.event({ kind: 'lease', peer: ri.address, file: 'Fehlerhafte Anfrage', error: e.message }); } };
    sock.on('message', onMsg);
    sock.on('error', (e) => this.emit('status', { ...this.status(), error: e.message }));
    this.sock = sock;
    // Antworten über einen an die gewählte Adresse gebundenen Socket senden, damit der Broadcast die richtige Netzwerkkarte nimmt
    try {
      const ss = dgram.createSocket({ type: 'udp4', reuseAddr: true });
      await new Promise((res, rej) => { ss.once('error', rej); ss.bind(port, host, () => { ss.removeListener('error', rej); res(); }); });
      ss.setBroadcast(true);
      ss.on('error', () => {});
      ss.on('message', onMsg); // Unicast-Anfragen (Verlängerung) an die gewählte Adresse landen hier
      this.sendSock = ss;
    } catch (_) { this.sendSock = null; }
    this.emit('status', this.status());
    return this.status();
  }

  // ---- Adressverwaltung ----
  leaseOf(mac) { return this.leases.get(mac) || null; }
  // gültiger Eintrag (Angebot, Lease oder als belegt gemeldet) für eine Adresse
  ownerOf(ip) { const now = Date.now(); for (const l of this.leases.values()) if (l.ip === ip && l.expires > now) return l; return null; }
  inPool(ip) { return ip >= this.cfg.start && ip <= this.cfg.end && ip !== this.cfg.srv; }
  usable(ip, mac) { if (!this.inPool(ip)) return false; const o = this.ownerOf(ip); return !o || o.mac === mac; }
  pick(mac, requested) {
    const own = this.leaseOf(mac);
    if (own && this.usable(own.ip, mac)) return own.ip;
    if (requested && this.usable(requested, mac)) return requested;
    for (let ip = this.cfg.start; ip <= this.cfg.end; ip++) if (this.usable(ip, mac)) return ip;
    return 0;
  }

  replyOptions(req, type) {
    const c = this.cfg, o = [[OPT.SERVER_ID, u32(c.srv)]];
    if (type === T.NAK) return o;
    if (req.type !== T.INFORM) o.push([OPT.LEASE, u32(c.lease)], [OPT.T1, u32(Math.floor(c.lease / 2))], [OPT.T2, u32(Math.floor(c.lease * 7 / 8))]);
    o.push([OPT.MASK, u32(c.mask)], [OPT.BROADCAST, u32((c.net | (~c.mask >>> 0)) >>> 0)]);
    if (c.router) o.push([OPT.ROUTER, ips([c.router])]);
    if (c.dns.length) o.push([OPT.DNS, ips(c.dns)]);
    if (c.domain) o.push([OPT.DOMAIN, Buffer.from(c.domain, 'utf8')]);
    if (c.tftpServer) o.push([OPT.TFTP, Buffer.from(c.tftpServer, 'utf8')]);
    if (c.bootFile) o.push([OPT.BOOTFILE, Buffer.from(c.bootFile, 'utf8')]);
    return o;
  }

  send(req, pkt) {
    let addr = '255.255.255.255', port = 68;
    if (req.giaddr) { addr = n2ip(req.giaddr); port = 67; }
    else if (req.ciaddr && req.type !== T.DISCOVER && !(req.flags & 0x8000)) addr = n2ip(req.ciaddr);
    const s = this.sendSock || this.sock;
    if (s) s.send(pkt, port, addr, () => {});
  }

  onPacket(msg) {
    const req = parsePacket(msg);
    if (!req || !req.type || req.htype !== 1) return;
    // dieselbe Anfrage über beide Sockets (Windows stellt Broadcasts auch dem gebundenen Socket zu) nur einmal bearbeiten
    const key = `${req.xid}:${req.type}:${req.mac}:${req.secs}`, now = Date.now();
    if (this.seen.get(key) > now - 1500) return;
    this.seen.set(key, now);
    if (this.seen.size > 500) for (const [k, t] of this.seen) if (t < now - 5000) this.seen.delete(k);
    const c = this.cfg, mac = req.mac, who = req.hostname ? `${mac} (${req.hostname})` : mac;
    const peer = req.giaddr ? `Relay ${n2ip(req.giaddr)}` : mac;
    // Relay aus einem anderen Netz: nur bedienen, wenn der Bereich dort liegt
    if (req.giaddr && ((req.giaddr & c.mask) >>> 0) !== c.net) return;
    switch (req.type) {
      case T.DISCOVER: {
        const ip = this.pick(mac, req.requested);
        if (!ip) { this.event({ kind: 'lease', peer, file: `Keine freie Adresse für ${who}`, error: 'Adressbereich erschöpft' }); return; }
        this.leases.set(mac, { mac, ip, host: req.hostname, state: 'offered', expires: Date.now() + OFFER_HOLD_MS });
        this.send(req, buildPacket(req, { type: T.OFFER, yiaddr: ip, siaddr: c.tftpServer && ip2n(c.tftpServer) !== null ? ip2n(c.tftpServer) : c.srv, options: this.replyOptions(req, T.OFFER), file: c.bootFile }));
        this.event({ kind: 'lease', peer, file: `Angebot ${n2ip(ip)} → ${who}`, detail: 'OFFER' });
        break;
      }
      case T.REQUEST: {
        if (req.serverId && req.serverId !== c.srv) { // Client hat sich für einen anderen Server entschieden
          const l = this.leaseOf(mac); if (l && l.state === 'offered') this.leases.delete(mac);
          return;
        }
        const ip = req.requested || req.ciaddr;
        if (!ip) return;
        if (((ip & c.mask) >>> 0) !== c.net || !this.usable(ip, mac)) {
          // nur widersprechen, wenn wir zuständig sind (gewählt oder Adresse aus unserem Netz)
          if (req.serverId === c.srv || ((ip & c.mask) >>> 0) === c.net || !req.ciaddr) {
            this.send(req, buildPacket(req, { type: T.NAK, options: this.replyOptions(req, T.NAK) }));
            this.event({ kind: 'lease', peer, file: `Abgelehnt: ${n2ip(ip)} für ${who}`, detail: 'NAK', error: 'NAK' });
          }
          return;
        }
        this.leases.set(mac, { mac, ip, host: req.hostname || (this.leaseOf(mac) || {}).host || '', state: 'bound', expires: Date.now() + c.lease * 1000 });
        this.send(req, buildPacket(req, { type: T.ACK, yiaddr: ip, siaddr: c.tftpServer && ip2n(c.tftpServer) !== null ? ip2n(c.tftpServer) : c.srv, options: this.replyOptions(req, T.ACK), file: c.bootFile }));
        this.event({ kind: 'lease', peer, file: `${n2ip(ip)} → ${who}`, detail: 'ACK' });
        this.emit('status', this.status());
        break;
      }
      case T.RELEASE: {
        const l = this.leaseOf(mac);
        if (l && l.ip === req.ciaddr) { this.leases.delete(mac); this.event({ kind: 'lease', peer, file: `Freigegeben: ${n2ip(l.ip)} von ${who}`, detail: 'RELEASE' }); this.emit('status', this.status()); }
        break;
      }
      case T.DECLINE: {
        const l = this.leaseOf(mac);
        if (l && req.requested && l.ip === req.requested) {
          this.leases.delete(mac);
          this.leases.set('declined:' + l.ip, { mac: '', ip: l.ip, state: 'declined', expires: Date.now() + 10 * 60000 });
          this.event({ kind: 'lease', peer, file: `${n2ip(l.ip)} wird bereits verwendet (von ${who} gemeldet)`, detail: 'DECLINE', error: 'Adresskonflikt' });
        }
        break;
      }
      case T.INFORM: {
        if (!req.ciaddr) return;
        this.send(req, buildPacket(req, { type: T.ACK, options: this.replyOptions(req, T.ACK) }));
        this.event({ kind: 'lease', peer, file: `Einstellungen an ${n2ip(req.ciaddr)} (${who})`, detail: 'INFORM' });
        break;
      }
      default:
    }
  }

  async stop() {
    const s = this.sock, ss = this.sendSock;
    this.sock = null; this.sendSock = null;
    if (ss) await new Promise(r => { try { ss.close(r); } catch (_) { r(); } });
    if (s) { await new Promise(r => { try { s.close(r); } catch (_) { r(); } }); this.emit('status', this.status()); }
    return this.status();
  }

  status() {
    const o = this.opts || {};
    const now = Date.now();
    const leases = [...this.leases.values()].filter(l => l.state === 'bound' && l.expires > now)
      .sort((a, b) => a.ip - b.ip).map(l => ({ mac: l.mac, ip: n2ip(l.ip), host: l.host || '', expires: l.expires }));
    return { ...this.baseStatus(), host: o.host || '', extra: o.extra || {}, leases };
  }
}

module.exports = { DhcpServer, parsePacket, buildPacket, normalizeConfig, ip2n, n2ip, T, OPT, TYPE_NAME };
