'use strict';
/**
 * Update unter Windows (ab 1.9.10):
 *
 *  Installierte Version (Setup) – automatisches Update:
 *   1. MacT-1000-<v>-setup.exe aus dem GitHub-Release laden (im Hintergrund, nach userData/updates/<v>)
 *   2. Größe und SHA-256 mit den Angaben von GitHub vergleichen, Datei als Windows-Programm prüfen
 *   3. bereitstellen; installiert wird erst nach dem Beenden: ein kleines PowerShell-Hilfsskript
 *      wartet auf das Ende von MacT-1000, startet den Installer still (/S --updated) und danach
 *      auf Wunsch MacT-1000 neu (--force-run). Einstellungen und Sessions bleiben erhalten.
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

/* Hilfsskript: wartet auf das Ende von MacT-1000, installiert still, startet ggf. neu */
const RUN_PS1 = `param([int]$AppPid, [string]$Setup, [string]$Relaunch, [string]$Log)
function Log($m) { Add-Content -LiteralPath $Log -Value ("[" + (Get-Date -Format 'yyyy-MM-dd HH:mm:ss') + "] " + $m) -Encoding UTF8 }
Log "warte auf Ende von PID $AppPid"
for ($i = 0; $i -lt 600; $i++) { if (-not (Get-Process -Id $AppPid -ErrorAction SilentlyContinue)) { break }; Start-Sleep -Milliseconds 200 }
if (Get-Process -Id $AppPid -ErrorAction SilentlyContinue) { Log "MacT-1000 läuft noch – Update abgebrochen"; exit 1 }
Start-Sleep -Milliseconds 500
$a = @('/S', '--updated')
if ($Relaunch -eq '1') { $a += '--force-run' }
Log ("starte " + $Setup + " " + ($a -join ' '))
try {
  # nicht -Wait: das würde auch auf das neu gestartete MacT-1000 (Kindprozess des Installers) warten
  $p = Start-Process -FilePath $Setup -ArgumentList $a -PassThru
  $p.WaitForExit()
  Log ("Installer beendet (Code " + $p.ExitCode + ")")
  exit $p.ExitCode
} catch {
  Log ("Installer konnte nicht gestartet werden: " + $_.Exception.Message)
  exit 2
}
`;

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
      if (/^run\.ps1$|^install\.log$|^pending\.json$/.test(n)) continue;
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
   * Startet das Hilfsskript (wartet auf das Ende dieses Prozesses, installiert still, startet ggf. neu).
   * Danach muss die App beendet werden. Bewusst synchron: wird auch beim Beenden (will-quit) aufgerufen.
   */
  install({ relaunch = true, pid = process.pid } = {}) {
    if (this.o.manualOnly) throw new Error('Die portable Version wird nicht automatisch installiert – bitte die neue EXE herunterladen und die alte ersetzen.');
    if (this.state.phase !== 'ready' || !this.state.staged) throw new Error('Kein Update bereit');
    const t = this.installTarget();
    if (!t.canInstall) throw new Error(t.reason);
    if (!fs.existsSync(this.state.staged)) { this.set({ phase: 'error', error: 'Der heruntergeladene Installer wurde inzwischen gelöscht – bitte erneut laden.' }); throw new Error(this.state.error); }
    const d = this.dir();
    const ps1 = path.join(d, 'run.ps1'), log = path.join(d, 'install.log');
    fs.writeFileSync(ps1, '\ufeff' + RUN_PS1, 'utf8'); // BOM: Windows PowerShell 5 liest das Skript sonst nicht als UTF-8
    fs.writeFileSync(path.join(d, 'pending.json'), JSON.stringify({ from: this.o.current, to: this.state.version, at: new Date().toISOString(), target: t.target, relaunch: !!relaunch }));
    fs.appendFileSync(log, `\n[${new Date().toISOString()}] Update ${this.o.current} -> ${this.state.version} in ${t.target}${t.needsAdmin ? ' (mit Administratorrechten)' : ''}\n`);
    const ps = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const args = ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', ps1, '-AppPid', String(pid), '-Setup', this.state.staged, '-Relaunch', relaunch ? '1' : '0', '-Log', log];
    const child = (this.o.spawn || spawn)(ps, args, { detached: true, stdio: 'ignore', windowsHide: true });
    if (child && child.on) child.on('error', (e) => { try { fs.appendFileSync(log, `Hilfsskript konnte nicht gestartet werden: ${e.message}\n`); } catch (_) {} this.set({ phase: 'error', error: 'Installer konnte nicht gestartet werden: ' + e.message }); });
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

module.exports = { Updater, pickAsset, assetName, ASSET_RE, KIND_RE, okHost, RUN_PS1 };
