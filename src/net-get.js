'use strict';
/*
 * HTTP(S)-Abrufe der Update-Funktion (Prüfung auf eine neue Version, Download des Pakets).
 *
 * In der App laufen sie über den Netzwerk-Stack von Chromium (Electron net), also wie im Browser:
 *  - Zertifikate werden mit dem Zertifikatsspeicher des Systems geprüft (macOS-Schlüsselbund und
 *    Konfigurationsprofile, Windows-Zertifikatsspeicher inkl. Gruppenrichtlinie).
 *  - Die Proxy-Einstellungen des Systems gelten (auch PAC/WPAD).
 * Firewalls mit TLS-Entschlüsselung (z. B. Palo Alto „SSL Forward Proxy“), deren Zertifizierungsstelle auf dem
 * Rechner verteilt ist, werden damit akzeptiert. Node.js (https) kennt dagegen nur seine eingebauten
 * Zertifikate, bricht dort mit „unknown CA“ ab und die Firewall protokolliert einen Entschlüsselungsfehler
 * (Certificate Pinning).
 *
 * Ohne Electron (Unit-Tests mit node) wird Node http/https verwendet.
 */
const fs = require('fs');
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const { URL } = require('url');

let electron = null;
try { const e = require('electron'); if (e && typeof e === 'object' && e.net && e.session) electron = e; } catch (_) { /* node */ }

// eigene Sitzung nur im Speicher: keine Cookies, kein Cache, unabhängig vom Fenster
const PARTITION = 'mact-net';
function netSession() { return electron ? electron.session.fromPartition(PARTITION, { cache: false }) : null; }
const usesChromium = () => !!electron;

const flat = (h) => Object.fromEntries(Object.entries(h || {}).map(([k, v]) => [k.toLowerCase(), Array.isArray(v) ? v.join(', ') : String(v)]));

/**
 * GET-Anfrage öffnen.
 * o.headers, o.timeout (ms bis zur Antwort), o.manualRedirect (Weiterleitung nicht folgen, sondern mit
 * status/location liefern), o.maxRedirects, o.allowUrl(u: URL) → Fehlermeldung, wenn die Adresse (auch nach
 * einer Weiterleitung) nicht erlaubt ist.
 * @returns {{ promise: Promise<{status, headers, location, stream}>, abort(err) }}  stream = Readable oder null
 */
function request(url, o = {}) {
  const { headers = {}, timeout = 10000, manualRedirect = false, maxRedirects = 5, allowUrl = null } = o;
  let abortFn = () => {};
  const promise = new Promise((resolve, reject) => {
    let settled = false, timer = null;
    const fail = (e) => { if (settled) return; settled = true; clearTimeout(timer); reject(e); };
    const ok = (r) => { if (settled) return; settled = true; clearTimeout(timer); resolve(r); };
    abortFn = (e) => fail(e);
    const denied = (u) => { try { return allowUrl ? allowUrl(new URL(u)) : null; } catch (e) { return e.message; } };
    const arm = () => { clearTimeout(timer); if (timeout > 0) timer = setTimeout(() => abortFn(new Error('Zeitüberschreitung')), timeout); };
    const first = denied(url);
    if (first) return fail(new Error(first));
    arm();
    if (electron) {
      // net ist erst nach „ready“ nutzbar (Update-Prüfung startet ohnehin erst mit dem Fenster)
      if (electron.app && !electron.app.isReady()) { electron.app.whenReady().then(() => startNet()); return; }
      startNet();
      return;
    }
    function startNet() {
      if (settled) return;
      let req;
      try {
        req = electron.net.request({ url, method: 'GET', session: netSession(), redirect: 'manual', cache: 'no-store', useSessionCookies: false });
        for (const [k, v] of Object.entries(headers)) req.setHeader(k, v);
      } catch (e) { return fail(e); }
      let left = maxRedirects;
      abortFn = (e) => { try { req.abort(); } catch (_) {} fail(e); };
      req.on('redirect', (status, _method, location, rh) => {
        if (manualRedirect) { ok({ status, headers: flat(rh), location, stream: null }); try { req.abort(); } catch (_) {} return; }
        if (left-- <= 0) return abortFn(new Error('Zu viele Weiterleitungen'));
        const d = denied(location);
        if (d) return abortFn(new Error(d));
        arm();
        req.followRedirect();
      });
      req.on('response', (res) => { const h = flat(res.headers); ok({ status: res.statusCode, headers: h, location: h.location || '', stream: res }); });
      req.on('error', (e) => fail(e));
      req.end();
    }
    // Node (Unit-Tests): Weiterleitungen selbst verfolgen
    const go = (u, left) => {
      const U = new URL(u);
      const req = (U.protocol === 'http:' ? http : https).get(U, { headers }, (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          const loc = new URL(res.headers.location, U).toString();
          res.resume();
          if (manualRedirect) return ok({ status: res.statusCode, headers: flat(res.headers), location: loc, stream: null });
          if (left <= 0) return fail(new Error('Zu viele Weiterleitungen'));
          const d = denied(loc);
          if (d) return fail(new Error(d));
          arm();
          return go(loc, left - 1);
        }
        const h = flat(res.headers);
        ok({ status: res.statusCode, headers: h, location: h.location || '', stream: res });
      });
      req.on('error', fail);
      abortFn = (e) => { try { req.destroy(e); } catch (_) {} fail(e); };
    };
    go(url, maxRedirects);
  });
  return { promise, abort: (e) => abortFn(e || new Error('abgebrochen')) };
}

/** Text abrufen (Weiterleitungen werden nicht verfolgt, sondern mit status/location geliefert) */
async function getText(url, { headers = {}, timeout = 10000, maxBytes = 2e6 } = {}) {
  const h = request(url, { headers, timeout, manualRedirect: true });
  const r = await h.promise;
  if (!r.stream) return { status: r.status, headers: r.headers, location: r.location, body: '' };
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0; let timer = null; let done = false;
    const end = (fn, v) => { if (done) return; done = true; clearTimeout(timer); fn(v); };
    const arm = () => { clearTimeout(timer); timer = setTimeout(() => { h.abort(new Error('Zeitüberschreitung')); end(reject, new Error('Zeitüberschreitung')); }, timeout); };
    arm();
    r.stream.on('data', (c) => { arm(); if (size < maxBytes) { chunks.push(Buffer.from(c)); size += c.length; } });
    r.stream.on('end', () => end(resolve, { status: r.status, headers: r.headers, location: r.location, body: Buffer.concat(chunks).toString('utf8') }));
    r.stream.on('error', (e) => end(reject, e));
    r.stream.on('aborted', () => end(reject, new Error('Verbindung abgebrochen')));
  });
}

/**
 * Datei herunterladen und dabei die SHA-256-Prüfsumme bilden.
 * o: headers, timeout (ms ohne neue Daten), maxRedirects, allowUrl, onTotal(bytes), onProgress(bytes)
 * @returns {{ promise: Promise<string>, abort(err) }}  (SHA-256 als Hex-Text)
 */
function download(url, file, o = {}) {
  const timeout = o.timeout ?? 30000;
  let h = null, stopped = null, rej = null;
  const promise = new Promise((resolve, reject) => {
    rej = reject;
    h = request(url, { headers: o.headers, timeout, maxRedirects: o.maxRedirects ?? 6, allowUrl: o.allowUrl });
    h.promise.then((r) => {
      if (stopped) return;
      if (r.status !== 200 || !r.stream) {
        h.abort(new Error('abgebrochen'));
        return reject(new Error(r.status === 404 ? 'Paket auf GitHub nicht gefunden (404)' : `Download fehlgeschlagen (HTTP ${r.status})`));
      }
      const total = Number(r.headers['content-length']) || 0;
      if (total && o.onTotal) o.onTotal(total);
      const hash = crypto.createHash('sha256');
      const out = fs.createWriteStream(file);
      let bytes = 0, timer = null, done = false;
      const fail = (e) => { if (done) return; done = true; clearTimeout(timer); out.destroy(); reject(stopped || e); };
      const arm = () => { clearTimeout(timer); timer = setTimeout(() => { const e = new Error('Zeitüberschreitung beim Download'); h.abort(e); fail(e); }, timeout); };
      arm();
      r.stream.on('data', (c) => { arm(); hash.update(c); bytes += c.length; if (o.onProgress) o.onProgress(bytes); });
      r.stream.on('error', fail);
      r.stream.on('aborted', () => fail(new Error('Verbindung abgebrochen')));
      out.on('error', fail);
      out.on('finish', () => {
        if (done) return;
        if (total && bytes !== total) return fail(new Error(`Download unvollständig (${bytes} von ${total} Bytes)`));
        done = true; clearTimeout(timer);
        resolve(hash.digest('hex'));
      });
      r.stream.pipe(out);
    }, (e) => reject(stopped || e));
  });
  return {
    promise,
    abort: (e) => { stopped = e || new Error('abgebrochen'); if (h) h.abort(stopped); if (rej) rej(stopped); }
  };
}

/** Verständliche Fehlermeldung für die Update-Funktion (Node- und Chromium-Fehler) */
function friendlyError(e) {
  const c = (e && e.code) || '';
  const m = String((e && e.message) || e || '');
  if (/ERR_CERT_|ERR_SSL_|ERR_BAD_SSL|CERT_|certificate/i.test(c + ' ' + m)) return 'Zertifikatsfehler bei der Verbindung zu GitHub – das Zertifikat ist auf diesem Rechner nicht vertrauenswürdig (Firewall mit TLS-Entschlüsselung, deren Zertifikat hier fehlt?)';
  if (/ERR_PROXY|ERR_TUNNEL_CONNECTION_FAILED|ERR_MANDATORY_PROXY/.test(m)) return 'Proxy-Fehler bei der Verbindung zu GitHub';
  if (c === 'ENOTFOUND' || c === 'EAI_AGAIN' || /ERR_NAME_NOT_RESOLVED|ERR_NAME_RESOLUTION_FAILED|ERR_INTERNET_DISCONNECTED|ERR_ADDRESS_UNREACHABLE|ERR_NETWORK_CHANGED/.test(m)) return 'GitHub nicht erreichbar (keine Internetverbindung oder DNS-Problem)';
  if (c === 'ECONNREFUSED' || c === 'ECONNRESET' || /ERR_CONNECTION_(REFUSED|RESET|CLOSED|ABORTED|FAILED|TIMED_OUT)|ERR_TIMED_OUT|ERR_EMPTY_RESPONSE/.test(m)) return 'Verbindung zu GitHub fehlgeschlagen';
  return m;
}

module.exports = { request, getText, download, friendlyError, netSession, usesChromium, PARTITION };
