'use strict';
const T = (x) => require('../renderer/i18n.js').t(x);
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile, execFileSync } = require('child_process');

const MS_APPS = [
  '/Applications/Windows App.app',
  '/Applications/Microsoft Remote Desktop.app',
  path.join(os.homedir(), 'Applications/Windows App.app')
];
const FREERDP_BINS = ['sdl3-freerdp', 'sdl-freerdp', 'xfreerdp3', 'xfreerdp'];

function which(bin) {
  try { return execFileSync('/usr/bin/which', [bin], { encoding: 'utf8', env: process.env }).trim() || null; }
  catch (_) {
    for (const d of ['/opt/homebrew/bin', '/usr/local/bin']) { const p = path.join(d, bin); if (fs.existsSync(p)) return p; }
    return null;
  }
}

function detectClients() {
  const res = [];
  if (process.platform === 'win32') {
    const mstsc = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'mstsc.exe');
    if (fs.existsSync(mstsc)) res.push({ id: 'mstsc', name: 'Remotedesktopverbindung (mstsc)', path: mstsc });
    return res;
  }
  for (const a of MS_APPS) if (fs.existsSync(a)) { res.push({ id: 'microsoft', name: path.basename(a, '.app'), path: a }); break; }
  for (const b of FREERDP_BINS) { const p = which(b); if (p) res.push({ id: 'freerdp', name: 'FreeRDP (' + b + ')', path: p }); }
  return res;
}

/** Sitzungsgröße für ein eingebettetes Fenster (Gerätepixel): etwas kleiner und mit gerader Breite,
 *  damit mstsc keine Bildlaufleisten zeigt (lieber 1–2 Pixel Rand als Scrollbars) */
function sessionSizeFor(w, h) {
  w = Math.max(200, Math.floor(Number(w) || 0) - 2); h = Math.max(200, Math.floor(Number(h) || 0) - 2);
  return { w: Math.min(8192, w - (w % 2)), h: Math.min(8192, h) };
}

function rdpFileContent(cfg, { embedSize = null } = {}) {
  const port = Number(cfg.port) || 3389;
  const user = cfg.username ? (cfg.domain ? `${cfg.domain}\\${cfg.username}` : cfg.username) : '';
  // eingebettet (Marvin Mode): immer im Fenster, Startgröße = Pane, Auflösung folgt der Pane-Größe
  if (embedSize) cfg = { ...cfg, resolution: 'dynamic', multimon: false };
  const full = cfg.resolution === 'fullscreen';
  let [w, h] = (cfg.resolution && cfg.resolution.includes('x') ? cfg.resolution : '1920x1080').split('x').map(Number);
  if (embedSize && embedSize.w >= 200 && embedSize.h >= 150) { w = Math.round(embedSize.w); h = Math.round(embedSize.h); }
  const lines = [
    `full address:s:${cfg.host}${port !== 3389 ? ':' + port : ''}`,
    user ? `username:s:${user}` : null,
    `screen mode id:i:${full ? 2 : 1}`,
    `desktopwidth:i:${w || 1920}`,
    `desktopheight:i:${h || 1080}`,
    `dynamic resolution:i:${cfg.resolution === 'dynamic' || !cfg.resolution ? 1 : 0}`,
    // eingebettet: kein Skalieren – mstsc soll die Remote-Auflösung an die Pane-Größe anpassen
    `smart sizing:i:${embedSize ? 0 : 1}`,
    `use multimon:i:${cfg.multimon ? 1 : 0}`,
    `session bpp:i:32`,
    `redirectclipboard:i:${cfg.clipboard === false ? 0 : 1}`,
    `audiomode:i:${cfg.audio ? 0 : 2}`,
    cfg.redirectDrives ? 'drivestoredirect:s:*' : null,
    `prompt for credentials:i:0`,
    `authentication level:i:${cfg.ignoreCert ? 0 : 2}`,
    cfg.gateway ? `gatewayhostname:s:${cfg.gateway}` : null,
    cfg.gateway ? 'gatewayusagemethod:i:1' : null,
    cfg.adminSession ? 'administrative session:i:1' : null
  ].filter(Boolean);
  return lines.join('\r\n') + '\r\n';
}

function freerdpArgs(cfg) {
  const port = Number(cfg.port) || 3389;
  const a = [`/v:${cfg.host}${port !== 3389 ? ':' + port : ''}`];
  if (cfg.username) a.push(`/u:${cfg.username}`);
  if (cfg.domain) a.push(`/d:${cfg.domain}`);
  if (cfg.resolution === 'fullscreen') a.push('/f');
  else if (cfg.resolution && cfg.resolution.includes('x')) a.push(`/size:${cfg.resolution}`);
  else a.push('/dynamic-resolution', '/size:1600x1000');
  if (cfg.multimon) a.push('/multimon');
  if (cfg.clipboard !== false) a.push('+clipboard');
  if (cfg.audio) a.push('/sound');
  if (cfg.redirectDrives) a.push(`/drive:home,${os.homedir()}`);
  if (cfg.ignoreCert) a.push('/cert:ignore');
  if (cfg.gateway) a.push(`/g:${cfg.gateway}`);
  if (cfg.adminSession) a.push('/admin');
  a.push('/from-stdin:force'); // Passwort interaktiv im Pane abfragen (nicht in der Prozessliste)
  return a;
}

/**
 * RDP öffnet ein eigenes Fenster (Windows App oder FreeRDP). Das Pane zeigt Status/Log
 * und dient bei FreeRDP zur Passworteingabe.
 */
class RdpSession {
  constructor(cfg, opts, emit, env = {}) {
    this.emit = emit;
    this.cfg = cfg;
    this.inner = null;
    this.child = null; // eingebettetes mstsc (Marvin Mode)
    this.hwnd = null;
    this.closed = false;
    this.env = env;
    const wantEmbed = (env.mode ? env.mode() : 'external') === 'internal';
    const clients = detectClients();
    let client = clients.find(c => c.id === (cfg.client || 'auto')) || null;
    if (!client && (cfg.client === 'auto' || !cfg.client)) client = clients[0] || null;
    // Windows: immer mstsc, auch wenn ein Mac-Client gespeichert ist (z. B. Konfiguration vom Mac)
    if (!client && process.platform === 'win32') client = clients[0] || null;

    emit('data', `\x1b[1mRDP → ${cfg.host}${cfg.port && cfg.port != 3389 ? ':' + cfg.port : ''}\x1b[0m\r\n`);
    if (!client && process.platform === 'win32') {
      emit('data', T('\r\n\x1b[31mmstsc.exe (Remotedesktopverbindung) wurde nicht gefunden.\x1b[0m\r\n'));
      setTimeout(() => emit('exit', { code: 1, message: 'kein RDP-Client', keep: true }), 0);
      return;
    }
    if (!client) {
      emit('data', T('\r\n\x1b[31mKein RDP-Client gefunden.\x1b[0m\r\n\r\nInstalliere eine der folgenden Optionen:\r\n' +
        '  • Microsoft \x1b[1mWindows App\x1b[0m (kostenlos im Mac App Store)\r\n' +
        '  • FreeRDP:  \x1b[36mbrew install freerdp\x1b[0m\r\n\r\nDanach mit „Neu verbinden“ im Pane-Menü erneut versuchen.\r\n'));
      setTimeout(() => emit('exit', { code: 1, message: 'kein RDP-Client', keep: true }), 0);
      return;
    }

    if (wantEmbed && client.id !== 'mstsc') {
      emit('data', T(process.platform === 'win32'
        ? '\x1b[33mMarvin Mode (intern) ist nur mit mstsc möglich – die Sitzung öffnet sich in einem eigenen Fenster.\x1b[0m\r\n'
        : '\x1b[33mMarvin Mode (intern) gibt es nur unter Windows – die Sitzung öffnet sich in einem eigenen Fenster.\x1b[0m\r\n'));
    }
    if (wantEmbed && client.id === 'mstsc' && env.parentHwnd) {
      this.startEmbedded(client, opts, env);
      return;
    }
    if (client.id === 'microsoft' || client.id === 'mstsc') {
      const dir = path.join(require('electron').app.getPath('userData'), 'rdp');
      fs.mkdirSync(dir, { recursive: true });
      const name = (cfg.name || cfg.host).replace(/[^\w.-]+/g, '_');
      const file = path.join(dir, `${name}.rdp`);
      fs.writeFileSync(file, rdpFileContent(cfg), { mode: 0o600 });
      emit('data', T(`\x1b[90mClient: ${client.name}\r\nRDP-Datei: ${file}\x1b[0m\r\n\r\n`));
      const started = (err) => {
        if (err) emit('data', T(`\x1b[31mFehler beim Start: ${err.message}\x1b[0m\r\n`));
        else emit('data', T(`\x1b[32mRDP-Sitzung im ${client.id === 'mstsc' ? 'Remotedesktop' : 'Windows-App'}-Fenster gestartet.\x1b[0m\r\n` +
          '\x1b[90mDas Remote-Desktop-Fenster läuft unabhängig von diesem Pane.\r\nFür erneutes Verbinden: Pane-Menü → „Neu verbinden“.\x1b[0m\r\n'));
      };
      if (client.id === 'mstsc') {
        // gespeichertes Passwort vor dem Start für mstsc hinterlegen (Windows-Anmeldeinformationsverwaltung)
        this.storeMstscCredential().then(() => {
          if (this.closed) return;
          try {
            const p = require('child_process').spawn(client.path, [file], { detached: true, stdio: 'ignore' });
            p.on('error', started); p.unref(); setTimeout(() => started(null), 300);
          } catch (e) { started(e); }
        });
      } else {
        if (cfg.password) emit('data', T('\x1b[90mHinweis: Die Windows App verwaltet Passwörter selbst – das in MacT-1000 gespeicherte Passwort kann ihr nicht übergeben werden.\x1b[0m\r\n'));
        execFile('/usr/bin/open', ['-a', client.path, file], started);
      }
      emit('status', { rdp: 'launched' });
    } else {
      const args = freerdpArgs(cfg);
      emit('data', T(`\x1b[90m${client.path} ${args.join(' ')}\x1b[0m\r\n`) + (cfg.password
        ? T('\x1b[90m(gespeichertes Passwort wird automatisch eingegeben)\x1b[0m\r\n\r\n')
        : T('\x1b[90m(Passwort wird hier im Pane abgefragt)\x1b[0m\r\n\r\n')));
      const pty = require('node-pty');
      this.inner = pty.spawn(client.path, args, {
        name: 'xterm-256color', cols: opts.cols || 80, rows: opts.rows || 24, cwd: os.homedir(), env: { ...process.env }
      });
      // gespeichertes Passwort einmal automatisch auf die Abfrage von FreeRDP eingeben
      let pwSent = !cfg.password, tail = '';
      this.inner.onData(d => {
        emit('data', d);
        if (pwSent) return;
        tail = (tail + d).slice(-200);
        if (/(password|passwort|kennwort)[^\n:]*:\s*$/i.test(tail.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, ''))) {
          pwSent = true;
          try { this.inner.write(cfg.password + '\r'); } catch (_) {}
        }
      });
      this.inner.onExit(({ exitCode }) => {
        this.inner = null;
        emit('data', T(`\r\n\x1b[90mFreeRDP beendet (Code ${exitCode}).\x1b[0m\r\n`));
        emit('exit', { code: exitCode, keep: true });
      });
    }
  }
  /** Marvin Mode: mstsc starten und sein Fenster in das Pane einbetten (nur Windows) */
  startEmbedded(client, opts, env) {
    this.embedClient = client;
    this.embedEnv = env;
    this.emit('data', T(`\x1b[90mClient: ${client.name} – Marvin Mode (im Anwendungsfenster)\x1b[0m\r\n`));
    // Startgröße = tatsächliche Pane-Größe in Bildschirm-Pixeln. Das Fenster meldet sie kurz nach dem Start
    // (rdpEmbedLoop); bis zu 2 s darauf warten, sonst die beim Öffnen gemessene Größe nehmen.
    const t0 = Date.now();
    const go = () => {
      if (this.closed) return;
      const scr = this.rect && env.toScreen ? env.toScreen(this.rect) : null;
      if (!scr && Date.now() - t0 < 2000) { setTimeout(go, 100); return; }
      const valid = (w, h) => Number(w) >= 200 && Number(h) >= 150;
      this.sessionSize = scr && valid(scr.w, scr.h) ? sessionSizeFor(scr.w, scr.h)
        : valid(opts.pxW, opts.pxH) ? sessionSizeFor(opts.pxW, opts.pxH) : { w: 1280, h: 800 };
      this.emit('data', scr ? T(`\x1b[90mPane ${scr.w}×${scr.h} – Auflösung der Sitzung ${this.sessionSize.w}×${this.sessionSize.h}\x1b[0m\r\n`)
        : T(`\x1b[90mPane-Größe unbekannt – Auflösung der Sitzung ${this.sessionSize.w}×${this.sessionSize.h}\x1b[0m\r\n`));
      // RDP-Steuerelement (Auflösung ohne Neuanmeldung änderbar); mstsc.exe nur, wenn es nicht verfügbar ist
      if ((process.platform === 'win32' || env.AxRdp) && !this._axFailed) {
        this.startAx().catch((e) => {
          if (this.closed) return;
          this.emit('data', T(`\x1b[33mRDP-Steuerelement konnte nicht gestartet werden – es wird mstsc verwendet.\x1b[0m\r\n`) + `\x1b[90m${String(e && e.message || e)}\x1b[0m\r\n`);
          this.axFallback();
        });
      }
      else this.launchEmbedded(false);
    };
    go();
  }
  /** Benutzer/Passwort der Session für mstsc hinterlegen (TERMSRV/<host>); nur Windows, nur wenn gespeichert */
  async storeMstscCredential() {
    const { cfg, emit } = this;
    if (process.platform !== 'win32' && !this.env.storeCredential) return;
    if (!cfg.password || !cfg.username) return;
    const store = this.env.storeCredential || require('./win-cred').storeRdpCredential;
    const r = await store(cfg);
    this._credStored = !!(r && r.ok);
    emit('data', r && r.ok
      ? T('\x1b[90mGespeichertes Passwort für mstsc hinterlegt (Windows-Anmeldeinformationsverwaltung).\x1b[0m\r\n')
      : T(`\x1b[33mGespeichertes Passwort konnte nicht hinterlegt werden (${(r && r.error) || 'unbekannt'}) – mstsc fragt selbst.\x1b[0m\r\n`));
  }
  /** Eingabe im Pane abfragen (Benutzer mit Echo, Passwort ohne); null = abgebrochen (Strg+C) */
  ask(label, echo) {
    return new Promise((resolve) => { this._prompt = { buf: '', echo, resolve }; this.emit('data', label); });
  }
  promptInput(d) {
    const p = this._prompt;
    for (const ch of String(d)) {
      if (ch === '\r' || ch === '\n') { this._prompt = null; this.emit('data', '\r\n'); p.resolve(p.buf); return; }
      if (ch === '\x03') { this._prompt = null; this.emit('data', '^C\r\n'); p.resolve(null); return; }
      if (ch === '\x7f' || ch === '\b') { if (p.buf) { p.buf = p.buf.slice(0, -1); if (p.echo) this.emit('data', '\b \b'); } continue; }
      if (ch === '\x1b' || ch < ' ') continue;
      p.buf += ch;
      if (p.echo) this.emit('data', ch);
    }
  }
  /** Marvin Mode über das RDP-Steuerelement (rdp-ax.js) */
  async startAx() {
    const { cfg, emit } = this;
    const env = this.embedEnv;
    let user = cfg.username || '';
    if (!user) {
      user = await this.ask(T('Benutzer: '), true);
      if (user == null || this.closed) return this.cancelAx();
    }
    const who = `${cfg.domain && !/[\\@]/.test(user) ? cfg.domain + '\\' : ''}${user}@${cfg.host}`;
    let pass = cfg.password || '';
    if (!pass) {
      pass = await this.ask(T(`Passwort für ${who}: `), false);
      if (pass == null || this.closed) return this.cancelAx();
    }
    const Ax = env.AxRdp || require('./rdp-ax').AxRdp;
    emit('data', T('\x1b[90mRDP-Steuerelement wird gestartet…\x1b[0m\r\n'));
    const dir = env.axDir || path.join(require('electron').app.getPath('userData'), 'rdp');
    const ax = this.ax = new Ax(env.parentHwnd(), dir);
    this.axReady = false;
    // Startet das Steuerelement nicht (keine Rückmeldung), nicht ewig warten
    clearTimeout(this._axTimer);
    this._axTimer = setTimeout(() => {
      if (this.ax !== ax || this.axReady || this.closed) return;
      emit('data', T('\x1b[33mRDP-Steuerelement meldet sich nicht – es wird mstsc verwendet.\x1b[0m\r\n'));
      this.axFallback();
    }, Number(env.axTimeoutMs) || 45000);
    ax.on('line', (cmd, rest) => {
      if (this.ax !== ax) return;
      switch (cmd) {
        case 'ready': {
          this.axReady = true;
          clearTimeout(this._axTimer);
          const sz = this.sessionSize;
          const scale = env.scale ? Math.max(100, Math.min(500, Math.round(env.scale() * 100))) : 100;
          ax.set('server', cfg.host); ax.set('port', Number(cfg.port) || 3389);
          ax.set('user', user); ax.set('domain', cfg.domain || ''); ax.set('pass', pass);
          ax.set('gateway', cfg.gateway || ''); ax.set('clip', cfg.clipboard === false ? '0' : '1');
          ax.set('drives', cfg.redirectDrives ? '1' : '0'); ax.set('audio', cfg.audio ? '1' : '0');
          ax.set('cert', cfg.ignoreCert ? '1' : '0'); ax.set('admin', cfg.adminSession ? '1' : '0');
          ax.set('w', sz.w); ax.set('h', sz.h); ax.set('scale', scale);
          // erst das Fenster über das Pane legen (sichtbar), dann verbinden – das Steuerelement braucht ein sichtbares Fenster
          this._lastScr = null;
          this.embedRect(this.rect);
          ax.connect();
          emit('data', T(`\x1b[90mVerbinde als ${who} (${sz.w}×${sz.h})…\x1b[0m\r\n`));
          emit('status', { rdpEmbed: 'attached' });
          break;
        }
        case 'noax':
          if (this.closed) return;
          emit('data', T(`\x1b[33mRDP-Steuerelement nicht verfügbar (${rest}) – es wird mstsc verwendet.\x1b[0m\r\n`));
          this.axFallback();
          break;
        case 'login': emit('data', T(`\x1b[32mAngemeldet – RDP-Sitzung im Pane (${this.sessionSize.w}×${this.sessionSize.h}).\x1b[0m\r\n`)); break;
        case 'size': {
          const [w, h] = rest.split(' ').map(Number);
          if (w && h) { this.sessionSize = { w, h }; if (this._sizeAsked) emit('data', T(`\x1b[90mAuflösung angepasst: ${w}×${h}\x1b[0m\r\n`)); }
          break;
        }
        case 'reconnect': {
          const [w, h] = rest.split(' ').map(Number);
          emit('data', T(`\x1b[90mAuflösung ${w}×${h} – die Gegenseite kann sie nicht live ändern, die Sitzung wird mit der neuen Auflösung neu aufgebaut (ohne neue Anmeldung).\x1b[0m\r\n`));
          break;
        }
        case 'disconnected': {
          const [r, ext, d64] = rest.split(' ');
          const desc = d64 ? Buffer.from(d64, 'base64').toString('utf8').trim() : '';
          this.axDone = true;
          if (this.closed) return;
          emit('status', { rdpEmbed: 'detached' });
          emit('data', T(`\r\n\x1b[90mRDP-Sitzung getrennt (Grund ${r}${ext && ext !== '0' ? '/' + ext : ''}).\x1b[0m\r\n`) + (desc ? `\x1b[90m${desc}\x1b[0m\r\n` : ''));
          ax.quit();
          emit('exit', { code: Number(r) || 0, keep: true });
          break;
        }
        case 'error': emit('data', `\x1b[33m${rest}\x1b[0m\r\n`); break;
        case 'log': if (process.env.MACT_RDP_DEBUG) emit('data', `\x1b[90m${rest}\x1b[0m\r\n`); break;
      }
    });
    ax.on('exit', (code, err) => {
      if (this.ax !== ax || this.closed || this.axDone) return;
      if (!this.axReady) {
        emit('data', T(`\x1b[33mRDP-Steuerelement konnte nicht gestartet werden – es wird mstsc verwendet.\x1b[0m\r\n`) + (err ? `\x1b[90m${err.split(/\r?\n/).slice(0, 4).join('\r\n')}\x1b[0m\r\n` : ''));
        this.axFallback();
        return;
      }
      emit('status', { rdpEmbed: 'detached' });
      emit('data', T(`\r\n\x1b[90mRDP-Sitzung beendet (Code ${code}).\x1b[0m\r\n`));
      emit('exit', { code: code || 0, keep: true });
    });
  }
  axFallback() {
    clearTimeout(this._axTimer);
    const ax = this.ax;
    this.ax = null; this.axReady = false; this._axFailed = true;
    if (ax) ax.quit();
    this.launchEmbedded(false);
  }
  cancelAx() {
    if (this.closed) return;
    this.emit('data', T('\x1b[90mAbgebrochen.\x1b[0m\r\n'));
    this.emit('exit', { code: 1, keep: true });
  }
  /** mstsc mit der aktuellen Sitzungsgröße starten (auch beim Neuverbinden nach einer Größenänderung) */
  launchEmbedded(reconnect) {
    const { emit, cfg } = this;
    const client = this.embedClient, env = this.embedEnv;
    const embedMod = require('./rdp-embed');
    const dir = path.join(require('electron').app.getPath('userData'), 'rdp');
    fs.mkdirSync(dir, { recursive: true });
    const name = (cfg.name || cfg.host).replace(/[^\w.-]+/g, '_');
    const file = path.join(dir, `${name}-embedded.rdp`);
    const sz = this.sessionSize;
    fs.writeFileSync(file, rdpFileContent(cfg, { embedSize: sz }), { mode: 0o600 });
    if (!reconnect) emit('data', T(`\x1b[90mRDP-Datei: ${file}\x1b[0m\r\n\r\n`));
    if (!this._credStored && process.platform === 'win32' && cfg.password && cfg.username && !this._credTried) {
      this._credTried = true;
      this.storeMstscCredential().then(() => { if (!this.closed) this.launchEmbedded(reconnect); });
      return;
    }
    let child;
    try {
      child = require('child_process').spawn(client.path, [file], { stdio: 'ignore', windowsHide: false });
    } catch (e) {
      emit('data', T(`\x1b[31mFehler beim Start: ${e.message}\x1b[0m\r\n`));
      setTimeout(() => emit('exit', { code: 1, keep: true }), 0);
      return;
    }
    this.child = child;
    child.on('error', (e) => emit('data', T(`\x1b[31mFehler beim Start: ${e.message}\x1b[0m\r\n`)));
    child.on('exit', (code) => {
      if (this.child !== child) return; // beim Neuverbinden absichtlich beendet
      this.child = null;
      const had = this.hwnd; this.hwnd = null;
      clearTimeout(this._syncTimer); clearTimeout(this._probeTimer);
      if (this.closed) return;
      if (had) emit('status', { rdpEmbed: 'detached' });
      emit('data', T(`\r\n\x1b[90mRDP-Sitzung beendet (Code ${code}).\x1b[0m\r\n`));
      emit('exit', { code: code || 0, keep: true });
    });
    if (!reconnect) emit('data', T('\x1b[90mWarte auf das Remotedesktop-Fenster (Anmeldung/Zertifikat ggf. im eigenen Dialog bestätigen)…\x1b[0m\r\n'));
    embedMod.waitForWindow(child.pid, { cancelled: () => this.closed || this.child !== child }).then(async (hwnd) => {
      if (!hwnd || this.closed || this.child !== child) {
        if (!this.closed && this.child === child) emit('data', T('\x1b[33mDas Remotedesktop-Fenster konnte nicht eingebettet werden – es bleibt ein eigenes Fenster.\x1b[0m\r\n'));
        return;
      }
      const ok = await embedMod.embed(hwnd, env.parentHwnd());
      if (!ok || this.closed || this.child !== child) return;
      this.hwnd = hwnd;
      this._lastScr = null;
      this.embedRect(this.rect);
      if (reconnect) emit('data', T(`\x1b[32mNeu verbunden mit ${sz.w}×${sz.h}.\x1b[0m\r\n`));
      else {
        emit('data', T(`\x1b[32mRDP-Sitzung im Pane eingebettet (${sz.w}×${sz.h}).\x1b[0m\r\n`));
        emit('status', { rdpEmbed: 'attached' });
      }
    });
  }
  /** Position des Panes (CSS-Pixel im Fensterinhalt) oder null = verstecken (anderer Tab, Dialog offen …).
   *  Wird auch nach Verschieben/Größenänderung des Hauptfensters erneut aufgerufen. */
  embedRect(r) {
    this.rect = r && r.w > 0 && r.h > 0 ? r : null;
    if (this.ax) return this.axRect();
    if (!this.hwnd) return;
    const m = require('./rdp-embed');
    const scr = this.rect && this.env.toScreen ? this.env.toScreen(this.rect) : null;
    if (!scr) { m.hide(this.hwnd); return; }
    m.move(this.hwnd, scr);
    this._lastScr = scr;
    // Größe geändert → nach kurzer Ruhe die Auflösung der Remote-Sitzung anpassen
    const want = sessionSizeFor(scr.w, scr.h);
    clearTimeout(this._syncTimer);
    if (!this.sessionSize || Math.abs(want.w - this.sessionSize.w) > 4 || Math.abs(want.h - this.sessionSize.h) > 4) {
      this._syncTimer = setTimeout(() => this.syncResolution(), 800);
    }
  }
  /** RDP-Steuerelement: Fenster über das Pane legen, Auflösung nach kurzer Ruhe an die Pane-Größe anpassen */
  axRect() {
    if (!this.axReady) return;
    const scr = this.rect && this.env.toScreen ? this.env.toScreen(this.rect) : null;
    if (!scr) { this.ax.hide(); return; }
    this.ax.move(scr);
    this._lastScr = scr;
    const differs = (a, b) => !b || Math.abs(a.w - b.w) > 4 || Math.abs(a.h - b.h) > 4;
    clearTimeout(this._syncTimer);
    if (!differs(sessionSizeFor(scr.w, scr.h), this.sessionSize)) return;
    this._syncTimer = setTimeout(() => {
      if (!this.ax || this.closed || !this._lastScr) return;
      const want = sessionSizeFor(this._lastScr.w, this._lastScr.h);
      if (!differs(want, this.sessionSize)) return;
      this.sessionSize = want;
      this._sizeAsked = true;
      this.ax.size(want.w, want.h); // dynamisch, sonst Reconnect mit gespeicherten Anmeldedaten
    }, 800);
  }
  /**
   * Auflösung an die Pane-Größe anpassen:
   *  1. dynamisch: mstsc eine Größenänderung wie beim Ziehen am Fensterrand melden
   *     (WM_ENTERSIZEMOVE → Größe ändern → WM_EXITSIZEMOVE), das ändert die Auflösung ohne Neuverbinden
   *  2. nach 2,5 s prüfen: Nur wenn ein mstsc-Unterfenster genau die NEUE Sitzungsgröße hat und keines mehr
   *     die alte, hat die Gegenseite umgestellt. Sonst (auch wenn sich das nicht feststellen lässt)
   *     mstsc mit der neuen Auflösung neu verbinden – die Sitzung auf dem Server bleibt erhalten.
   */
  syncResolution() {
    const scr = this._lastScr;
    if (!this.hwnd || !scr || this.closed) return;
    const m = require('./rdp-embed');
    const old = this.sessionSize;
    const want = sessionSizeFor(scr.w, scr.h);
    if (old && Math.abs(want.w - old.w) <= 4 && Math.abs(want.h - old.h) <= 4) return;
    m.resize(this.hwnd, scr);
    const hwnd = this.hwnd;
    clearTimeout(this._probeTimer);
    this._probeTimer = setTimeout(async () => {
      if (this.hwnd !== hwnd || this.closed) return;
      const cur = this._lastScr && sessionSizeFor(this._lastScr.w, this._lastScr.h);
      if (!cur || cur.w !== want.w || cur.h !== want.h) return; // inzwischen wieder geändert – neuer Durchlauf folgt
      const hasNew = await m.probe(hwnd, want.w, want.h);
      const hasOld = old ? await m.probe(hwnd, old.w, old.h) : false;
      if (this.hwnd !== hwnd || this.closed) return;
      this.sessionSize = want;
      if (hasNew && !hasOld) { this.emit('data', T(`\x1b[90mAuflösung angepasst: ${want.w}×${want.h}\x1b[0m\r\n`)); return; }
      this.reconnectEmbedded();
    }, 2500);
  }
  /** mstsc beenden und mit der aktuellen Sitzungsgröße neu starten */
  reconnectEmbedded() {
    if (!this.child || this.closed) return;
    this.emit('data', T(`\x1b[90mAuflösung wird an die Pane-Größe angepasst – RDP verbindet neu (${this.sessionSize.w}×${this.sessionSize.h})…\x1b[0m\r\n`));
    const old = this.child;
    this.child = null; this.hwnd = null;
    try { old.kill(); } catch (_) {}
    setTimeout(() => { if (!this.closed) this.launchEmbedded(true); }, 800);
  }
  embedFocus() { if (this.ax) this.ax.focus(); else if (this.hwnd) require('./rdp-embed').focus(this.hwnd); }
  write(d) { if (this._prompt) return this.promptInput(d); if (this.inner) this.inner.write(d); }
  resize(c, r) { if (this.inner) try { this.inner.resize(c, r); } catch (_) {} }
  kill() {
    this.closed = true;
    clearTimeout(this._syncTimer); clearTimeout(this._probeTimer); clearTimeout(this._axTimer);
    if (this._prompt) { const p = this._prompt; this._prompt = null; p.resolve(null); }
    if (this.ax) { this.ax.quit(); this.ax = null; }
    if (this.inner) { try { this.inner.kill(); } catch (_) {} this.inner = null; }
    if (this.child) { try { this.child.kill(); } catch (_) {} this.child = null; this.hwnd = null; }
  }
}

module.exports = { RdpSession, detectClients, rdpFileContent, freerdpArgs, sessionSizeFor };
