'use strict';
/**
 * Update unter Windows (ab 1.9.10):
 *
 *  Installierte Version (Setup) – automatisches Update:
 *   1. MacT-1000-<v>-setup.exe aus dem GitHub-Release laden (im Hintergrund, nach userData/updates/<v>)
 *   2. Größe und SHA-256 mit den Angaben von GitHub vergleichen, Datei als Windows-Programm prüfen
 *   3. bereitstellen; zum Installieren wird der Installer direkt still gestartet (/S --updated, beim
 *      Neustart zusätzlich --force-run) und MacT-1000 beendet sich. Der Installer wartet selbst, bis
 *      MacT-1000 zu ist, installiert und startet es auf Wunsch neu (wie electron-updater).
 *      Bewusst ohne PowerShell-Skriptdatei: Gruppenrichtlinien (Ausführungsrichtlinie) blockieren sie
 *      auf vielen Firmenrechnern – so lief das Update in 1.9.10 nicht an.
 *   „Jetzt neu starten“ installiert sofort, „Später“ beim nächsten Beenden.
 *
 *  Portable EXE – nur Hinweis wie bisher:
 *   „Herunterladen“ startet den Download von MacT-1000-<v>-portable.exe im Standard-Browser.
 */
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { spawn } = require('child_process');
const { cmpVer } = require('./version');
const MacUpdater = require('./updater-mac').Updater; // gemeinsamer Download-Code (https, Weiterleitungen, Fortschritt, SHA-256)

const REPO_DL = 'https://github.com/denkteich/MacT-1000/releases/download';
const RELEASES = 'https://github.com/denkteich/MacT-1000/releases';
const KIND_RE = { setup: /^MacT-1000-(\d+\.\d+\.\d+[^-]*)-setup\.exe$/i, portable: /^MacT-1000-(\d+\.\d+\.\d+[^-]*)-portable\.exe$/i };
const assetName = (v, kind = 'setup') => `MacT-1000-${v}-${kind === 'portable' ? 'portable' : 'setup'}.exe`;
const ASSET_RE = KIND_RE.setup;
const okHost = (u) => { try { const x = new URL(u); return x.protocol === 'https:' && /(^|\.)github\.com$/.test(x.hostname); } catch (_) { return false; } };
const fmtMB = (n) => (n / 1048576).toFixed(1).replace('.', ',') + ' MB';

/** Passende Datei aus dem Release (Ergebnis von checkLatest) */
function pickAsset(info, kind = 'setup') {
  const list = (info && Array.isArray(info.assets)) ? info.assets : [];
  const a = list.find(x => KIND_RE[kind === 'portable' ? 'portable' : 'setup'].test(x.name || ''));
  if (a) return { name: a.name, size: a.size || 0, digest: a.digest || '', url: a.url };
  // Ausweichweg (Release-Seite statt API): Name nach Konvention, ohne Prüfsumme
  if (info && info.tag && info.latest && info.source === 'page') {
    const name = assetName(info.latest, kind);
    return { name, size: 0, digest: '', url: `${REPO_DL}/${encodeURIComponent(info.tag)}/${name}` };
  }
  return null;
}

class Updater extends MacUpdater {
  /**
   * @param {object} o
   *  dir()        Arbeitsverzeichnis (userData/updates)
   *  current      laufende Version
   *  manualOnly   true = portable EXE (nur Hinweis, Download im Browser)
   *  installDir() Installationsordner der laufenden Setup-Version oder null (Entwicklungsmodus)
   *  openUrl(url) öffnet eine Adresse im Standard-Browser (shell.openExternal)
   *  allowAnyHost Tests: auch andere Server als GitHub zulassen
   *  spawn        Tests: Ersatz für child_process.spawn
   */
  constructor(o) { super(o); }
  kind() { return this.o.manualOnly ? 'portable' : 'setup'; }
  status() {
    if (this.o.manualOnly) return { ...this.state, manual: true, notifyOnly: true, kind: 'portable', canInstall: true };
    return { ...this.state, kind: 'setup', ...this.installTarget() };
  }

  installTarget() {
    const target = this.o.installDir && this.o.installDir();
    if (!target) return { canInstall: false, reason: 'Automatische Updates funktionieren nur in der installierten Version (nicht im Entwicklungsmodus).' };
    let admin = false;
    try { fs.accessSync(target, fs.constants.W_OK); } catch (_) { admin = true; }
    return { canInstall: true, target, needsAdmin: admin };
  }

  async cleanup(keepVersion) {
    const d = this.dir();
    let names = [];
    try { names = await fsp.readdir(d); } catch (_) { return; }
    for (const n of names) {
      if (/^install\.log$|^pending\.json$/.test(n)) continue;
      if (keepVersion && n === keepVersion) continue;
      await fsp.rm(path.join(d, n), { recursive: true, force: true }).catch(() => {});
    }
  }

  /** Portable: Download im Browser starten. Setup: Installer laden, prüfen und bereitstellen. */
  async prepare(info) {
    if (this.o.manualOnly) return this.openInBrowser(info);
    if (['downloading', 'verifying'].includes(this.state.phase)) return this.status();
    if (this.state.phase === 'ready' && info && this.state.version === info.latest) return this.status();
    if (!info || !info.latest || !(cmpVer(info.latest, this.o.current) > 0)) throw new Error('Keine neuere Version vorhanden');
    const asset = pickAsset(info, 'setup');
    const base = { version: info.latest, from: this.o.current, url: info.url, bytes: 0, total: 0, error: '', asset: asset ? asset.name : assetName(info.latest), digestChecked: false };
    if (!asset) { this.set({ ...base, phase: 'error', error: `Im Release ${info.tag || info.latest} gibt es keinen Installer (${assetName(info.latest)}).` }); return this.status(); }
    const t = this.installTarget();
    if (!t.canInstall) { this.set({ ...base, phase: 'error', error: t.reason }); return this.status(); }
    this.cancelled = false;
    this.set({ ...base, phase: 'downloading', total: asset.size || 0, startedAt: Date.now() });
    const dir = path.join(this.dir(), info.latest);
    try {
      await this.cleanup();
      await fsp.mkdir(dir, { recursive: true });
      const exe = path.join(dir, asset.name);
      const hash = await this.download(asset, exe);
      this.set({ phase: 'verifying' });
      const st = await fsp.stat(exe);
      if (asset.size && st.size !== asset.size) throw new Error(`Download unvollständig (${fmtMB(st.size)} statt ${fmtMB(asset.size)})`);
      let digestChecked = false;
      if (asset.digest) {
        const m = /^sha256:([0-9a-f]{64})$/i.exec(asset.digest);
        if (m) { if (m[1].toLowerCase() !== hash) throw new Error('Prüfsumme (SHA-256) stimmt nicht – Download beschädigt oder verändert. Update abgebrochen.'); digestChecked = true; }
      }
      const fh = await fsp.open(exe, 'r');
      const head = Buffer.alloc(2);
      try { await fh.read(head, 0, 2, 0); } finally { await fh.close(); }
      if (head.toString('latin1') !== 'MZ') throw new Error('Die heruntergeladene Datei ist kein Windows-Installer.');
      this.set({ phase: 'ready', staged: exe, digestChecked, sha256: hash, readyAt: Date.now() });
    } catch (e) {
      await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
      this.set({ phase: this.cancelled ? 'idle' : 'error', error: this.cancelled ? '' : (e.message || String(e)) });
    } finally { this.req = null; }
    return this.status();
  }

  async openInBrowser(info) {
    if (!info || !info.latest || !(cmpVer(info.latest, this.o.current) > 0)) throw new Error('Keine neuere Version vorhanden');
    const asset = pickAsset(info, 'portable');
    let url = asset && asset.url;
    let fallback = false;
    if (!url || (!this.o.allowAnyHost && !okHost(url))) { url = (info.url && okHost(info.url)) ? info.url : RELEASES; fallback = true; }
    if (this.o.openUrl) await this.o.openUrl(url);
    this.set({ phase: 'opened', version: info.latest, from: this.o.current, asset: asset ? asset.name : assetName(info.latest, 'portable'), openedUrl: url, fallback, openedAt: Date.now() });
    return this.status();
  }

  /**
   * Startet den Installer still und losgelöst von MacT-1000; danach muss die App beendet werden.
   * Der Installer (electron-builder, --updated) wartet selbst auf das Ende von MacT-1000.
   * Bewusst synchron: wird auch beim Beenden (will-quit) aufgerufen.
   */
  install({ relaunch = true } = {}) {
    if (this.o.manualOnly) throw new Error('Die portable Version wird nicht automatisch installiert – bitte die neue EXE herunterladen und die alte ersetzen.');
    if (this.state.phase !== 'ready' || !this.state.staged) throw new Error('Kein Update bereit');
    const t = this.installTarget();
    if (!t.canInstall) throw new Error(t.reason);
    if (!fs.existsSync(this.state.staged)) { this.set({ phase: 'error', error: 'Der heruntergeladene Installer wurde inzwischen gelöscht – bitte erneut laden.' }); throw new Error(this.state.error); }
    const d = this.dir();
    const log = path.join(d, 'install.log');
    const args = ['/S', '--updated'].concat(relaunch ? ['--force-run'] : []);
    fs.writeFileSync(path.join(d, 'pending.json'), JSON.stringify({ from: this.o.current, to: this.state.version, at: new Date().toISOString(), target: t.target, relaunch: !!relaunch }));
    fs.appendFileSync(log, `\n[${new Date().toISOString()}] Update ${this.o.current} -> ${this.state.version} in ${t.target}${t.needsAdmin ? ' (mit Administratorrechten)' : ''}\n  starte ${this.state.staged} ${args.join(' ')}\n`);
    let child;
    try {
      child = (this.o.spawn || spawn)(this.state.staged, args, { detached: true, stdio: 'ignore', cwd: path.dirname(this.state.staged) });
    } catch (e) {
      fs.appendFileSync(log, `  Installer konnte nicht gestartet werden: ${e.message}\n`);
      try { fs.rmSync(path.join(d, 'pending.json'), { force: true }); } catch (_) {}
      this.set({ phase: 'error', error: 'Installer konnte nicht gestartet werden: ' + e.message });
      throw e;
    }
    if (child && child.on) child.on('error', (e) => { try { fs.appendFileSync(log, `  Installer konnte nicht gestartet werden: ${e.message}\n`); } catch (_) {} });
    if (child && child.pid) fs.appendFileSync(log, `  Installer läuft (PID ${child.pid})\n`);
    if (child && child.unref) child.unref();
    this.set({ phase: 'installing', relaunch: !!relaunch });
    return this.status();
  }

  /** Nach dem Start: Ergebnis eines vorherigen Updates auswerten (wie macOS). */
  async takeResult() {
    if (this.o.manualOnly) { await this.cleanup(); return null; }
    return super.takeResult();
  }
}

module.exports = { Updater, pickAsset, assetName, ASSET_RE, KIND_RE, okHost };
