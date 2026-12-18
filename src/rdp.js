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
        try {
          const p = require('child_process').spawn(client.path, [file], { detached: true, stdio: 'ignore' });
          p.on('error', started); p.unref(); setTimeout(() => started(null), 300);
        } catch (e) { started(e); }
      } else execFile('/usr/bin/open', ['-a', client.path, file], started);
      emit('status', { rdp: 'launched' });
    } else {
      const args = freerdpArgs(cfg);
      emit('data', T(`\x1b[90m${client.path} ${args.join(' ')}\x1b[0m\r\n\x1b[90m(Passwort wird hier im Pane abgefragt)\x1b[0m\r\n\r\n`));
      const pty = require('node-pty');
      this.inner = pty.spawn(client.path, args, {
        name: 'xterm-256color', cols: opts.cols || 80, rows: opts.rows || 24, cwd: os.homedir(), env: { ...process.env }
      });
      this.inner.onData(d => emit('data', d));
      this.inner.onExit(({ exitCode }) => {
        this.inner = null;
        emit('data', T(`\r\n\x1b[90mFreeRDP beendet (Code ${exitCode}).\x1b[0m\r\n`));
        emit('exit', { code: exitCode, keep: true });
      });
    }
  }
  /** Marvin Mode: mstsc starten und sein Fenster in das Pane einbetten (nur Windows) */
  startEmbedded(client, opts, env) {
    const { emit, cfg } = this;
    const embedMod = require('./rdp-embed');
    const dir = path.join(require('electron').app.getPath('userData'), 'rdp');
    fs.mkdirSync(dir, { recursive: true });
    const name = (cfg.name || cfg.host).replace(/[^\w.-]+/g, '_');
    const file = path.join(dir, `${name}-embedded.rdp`);
    fs.writeFileSync(file, rdpFileContent(cfg, { embedSize: { w: opts.pxW, h: opts.pxH } }), { mode: 0o600 });
    emit('data', T(`\x1b[90mClient: ${client.name} – Marvin Mode (im Anwendungsfenster)\r\nRDP-Datei: ${file}\x1b[0m\r\n\r\n`));
    try {
      this.child = require('child_process').spawn(client.path, [file], { stdio: 'ignore', windowsHide: false });
    } catch (e) {
      emit('data', T(`\x1b[31mFehler beim Start: ${e.message}\x1b[0m\r\n`));
      setTimeout(() => emit('exit', { code: 1, keep: true }), 0);
      return;
    }
    this.child.on('error', (e) => emit('data', T(`\x1b[31mFehler beim Start: ${e.message}\x1b[0m\r\n`)));
    this.child.on('exit', (code) => {
      this.child = null;
      const had = this.hwnd; this.hwnd = null;
      if (this.closed) return;
      if (had) emit('status', { rdpEmbed: 'detached' });
      emit('data', T(`\r\n\x1b[90mRDP-Sitzung beendet (Code ${code}).\x1b[0m\r\n`));
      emit('exit', { code: code || 0, keep: true });
    });
    emit('data', T('\x1b[90mWarte auf das Remotedesktop-Fenster (Anmeldung/Zertifikat ggf. im eigenen Dialog bestätigen)…\x1b[0m\r\n'));
    const pid = this.child.pid;
    embedMod.waitForWindow(pid, { cancelled: () => this.closed || !this.child }).then(async (hwnd) => {
      if (!hwnd || this.closed || !this.child) {
        if (!this.closed && this.child) emit('data', T('\x1b[33mDas Remotedesktop-Fenster konnte nicht eingebettet werden – es bleibt ein eigenes Fenster.\x1b[0m\r\n'));
        return;
      }
      const ok = await embedMod.embed(hwnd, env.parentHwnd());
      if (!ok || this.closed) return;
      this.hwnd = hwnd;
      this.embedRect(this.rect);
      emit('data', T('\x1b[32mRDP-Sitzung im Pane eingebettet.\x1b[0m\r\n'));
      emit('status', { rdpEmbed: 'attached' });
    });
  }
  /** Position des Panes (CSS-Pixel im Fensterinhalt) oder null = verstecken (anderer Tab, Dialog offen …).
   *  Wird auch nach Verschieben/Größenänderung des Hauptfensters erneut aufgerufen. */
  embedRect(r) {
    this.rect = r && r.w > 0 && r.h > 0 ? r : null;
    if (!this.hwnd) return;
    const m = require('./rdp-embed');
    const scr = this.rect && this.env.toScreen ? this.env.toScreen(this.rect) : null;
    if (scr) m.move(this.hwnd, scr); else m.hide(this.hwnd);
    // Nach einer Größenänderung (entprellt) mstsc das Ende eines „Ziehens“ melden:
    // erst dann passt es die Auflösung der Remote-Sitzung an (dynamic resolution)
    if (scr && (!this._lastSize || this._lastSize.w !== scr.w || this._lastSize.h !== scr.h)) {
      const first = !this._lastSize;
      this._lastSize = { w: scr.w, h: scr.h };
      if (!first) {
        clearTimeout(this._sizedTimer);
        this._sizedTimer = setTimeout(() => { if (this.hwnd) m.sized(this.hwnd); }, 500);
      }
    }
  }
  embedFocus() { if (this.hwnd) require('./rdp-embed').focus(this.hwnd); }
  write(d) { if (this.inner) this.inner.write(d); }
  resize(c, r) { if (this.inner) try { this.inner.resize(c, r); } catch (_) {} }
  kill() {
    this.closed = true;
    if (this.inner) { try { this.inner.kill(); } catch (_) {} this.inner = null; }
    if (this.child) { try { this.child.kill(); } catch (_) {} this.child = null; this.hwnd = null; }
  }
}

module.exports = { RdpSession, detectClients, rdpFileContent, freerdpArgs };
