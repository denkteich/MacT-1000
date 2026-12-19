'use strict';
/**
 * Gespeichertes RDP-Passwort für mstsc (externe RDP-Sitzungen und Rückfallweg des Marvin Mode):
 * Vor dem Start wird es in der Windows-Anmeldeinformationsverwaltung als „TERMSRV/<host>“ hinterlegt –
 * genau dort, wo mstsc selbst gespeicherte Anmeldedaten sucht (wie „cmdkey /generic:TERMSRV/<host>“).
 *
 * Das Passwort geht über stdin an einen kurzen PowerShell-Aufruf (CredWrite aus advapi32), nicht über
 * die Befehlszeile – so taucht es nicht in der Prozessliste auf. Kein Skript auf der Platte
 * (-EncodedCommand, nicht von der Ausführungsrichtlinie betroffen).
 */
const { spawn } = require('child_process');
const path = require('path');

const CS = `
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class MactCred {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct CREDENTIAL {
    public int Flags; public int Type; public string TargetName; public string Comment;
    public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
    public int CredentialBlobSize; public IntPtr CredentialBlob; public int Persist;
    public int AttributeCount; public IntPtr Attributes; public string TargetAlias; public string UserName;
  }
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool CredWrite(ref CREDENTIAL c, int flags);
  public static int Write(string target, string user, string pass) {
    byte[] b = Encoding.Unicode.GetBytes(pass);
    CREDENTIAL c = new CREDENTIAL();
    c.Type = 1;        // CRED_TYPE_GENERIC (wie cmdkey /generic)
    c.Persist = 2;     // CRED_PERSIST_LOCAL_MACHINE
    c.TargetName = target;
    c.UserName = user;
    c.CredentialBlobSize = b.Length;
    c.CredentialBlob = Marshal.AllocCoTaskMem(Math.Max(b.Length, 1));
    try {
      Marshal.Copy(b, 0, c.CredentialBlob, b.Length);
      return CredWrite(ref c, 0) ? 0 : Marshal.GetLastWin32Error();
    } finally { Marshal.FreeCoTaskMem(c.CredentialBlob); }
  }
}`;

const PS = `
$ErrorActionPreference = 'Stop'
try {
  Add-Type -IgnoreWarnings -TypeDefinition @'
${CS}
'@
  $d = { param($s) [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($s)) }
  $t = & $d ([Console]::In.ReadLine()); $u = & $d ([Console]::In.ReadLine()); $p = & $d ([Console]::In.ReadLine())
  [Console]::Out.WriteLine('result ' + [MactCred]::Write($t, $u, $p))
} catch { [Console]::Out.WriteLine('error ' + $_.Exception.Message.Replace([char]10, ' ').Replace([char]13, ' ')) }
`;

const b64 = (s) => Buffer.from(String(s == null ? '' : s), 'utf8').toString('base64');

/** Benutzername so, wie mstsc ihn erwartet (DOMÄNE\\benutzer, falls eine Domäne angegeben ist) */
function rdpUser(cfg) {
  const u = cfg.username || '';
  return cfg.domain && !/[\\@]/.test(u) ? `${cfg.domain}\\${u}` : u;
}

/**
 * Hinterlegt Benutzer/Passwort für mstsc. Liefert { ok, error } und wartet höchstens timeoutMs.
 * @param o.spawn  Tests: Ersatz für child_process.spawn
 */
function storeRdpCredential(cfg, { timeoutMs = 15000, spawn: sp = spawn } = {}) {
  return new Promise((resolve) => {
    if (!cfg || !cfg.host || !cfg.username || !cfg.password) return resolve({ ok: false, error: 'kein Benutzer/Passwort' });
    const ps = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const enc = Buffer.from(PS, 'utf16le').toString('base64');
    let proc, out = '', done = false;
    const finish = (r) => { if (done) return; done = true; clearTimeout(timer); resolve(r); };
    const timer = setTimeout(() => { try { proc && proc.kill(); } catch (_) {} finish({ ok: false, error: 'Zeitüberschreitung' }); }, timeoutMs);
    try {
      proc = sp(ps, ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', enc], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    } catch (e) { return finish({ ok: false, error: e.message }); }
    proc.on('error', (e) => finish({ ok: false, error: e.message }));
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (d) => { out += d; });
    proc.on('exit', () => {
      const m = /result (\d+)/.exec(out);
      if (m) finish(m[1] === '0' ? { ok: true } : { ok: false, error: `CredWrite-Fehler ${m[1]}` });
      else finish({ ok: false, error: (/error (.*)/.exec(out) || [])[1] || 'keine Antwort' });
    });
    const host = String(cfg.host).replace(/:\d+$/, '');
    proc.stdin.write(`${b64('TERMSRV/' + host)}\n${b64(rdpUser(cfg))}\n${b64(cfg.password)}\n`);
    proc.stdin.end();
  });
}

module.exports = { storeRdpCredential, rdpUser, CS, PS };
