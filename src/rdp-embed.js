'use strict';
/**
 * „Marvin Mode“: RDP-Fenster (mstsc) unter Windows über das Pane im MacT-1000-Fenster legen.
 * Ein PowerShell-Hilfsprozess ruft user32 (EnumWindows, SetWindowLongPtr, SetWindowPos …) auf und
 * nimmt Befehle zeilenweise über stdin entgegen – ohne native Node-Module.
 *
 * Das mstsc-Fenster wird NICHT per SetParent zum Kindfenster gemacht: Electron/Chromium zeichnet
 * über DirectComposition (WS_EX_NOREDIRECTIONBITMAP), ein fremdes Kindfenster bliebe dort unsichtbar
 * (Eingaben kommen an, aber kein Bild). Stattdessen wird es ein rahmenloses, „besessenes“ Fenster
 * (Owner = Hauptfenster): Es liegt immer direkt über MacT-1000, verschwindet beim Minimieren mit und
 * erscheint nicht in der Taskleiste. Die Position kommt in Bildschirm-Pixeln.
 *
 * Befehle:  find <tag> <pid>                 → "found <tag> <hwnd>" (0 = noch nicht da)
 *           embed <hwnd> <ownerHwnd>         → "embedded <hwnd>"
 *           move <hwnd> <x> <y> <w> <h>      (physische Bildschirm-Pixel)
 *           sized <hwnd>                     (Größenänderung fertig → Remote-Auflösung anpassen)
 *           hide <hwnd> | focus <hwnd>
 */
const { spawn } = require('child_process');
const path = require('path');

const CS = `
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class MactEmbed {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern IntPtr SetParent(IntPtr c, IntPtr p);
  [DllImport("user32.dll", EntryPoint = "GetWindowLongPtrW")] public static extern IntPtr GetWindowLongPtr(IntPtr h, int i);
  [DllImport("user32.dll", EntryPoint = "SetWindowLongPtrW")] public static extern IntPtr SetWindowLongPtr(IntPtr h, int i, IntPtr v);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int w, int hh, uint f);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int c);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern IntPtr SetFocus(IntPtr h);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, uint m, IntPtr w, IntPtr l);
  public static void Sized(IntPtr h) {
    PostMessage(h, 0x0231, IntPtr.Zero, IntPtr.Zero); // WM_ENTERSIZEMOVE
    PostMessage(h, 0x0232, IntPtr.Zero, IntPtr.Zero); // WM_EXITSIZEMOVE → mstsc passt die Remote-Auflösung an
  }
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  public static long Find(uint pid, string cls) {
    IntPtr found = IntPtr.Zero;
    EnumWindows(delegate (IntPtr h, IntPtr l) {
      uint p; GetWindowThreadProcessId(h, out p);
      if (p != pid) return true;
      StringBuilder sb = new StringBuilder(256); GetClassName(h, sb, 256);
      if (sb.ToString() == cls && IsWindowVisible(h)) { found = h; return false; }
      return true;
    }, IntPtr.Zero);
    return found.ToInt64();
  }
  [DllImport("user32.dll")] public static extern bool IsZoomed(IntPtr h);
  [DllImport("user32.dll")] public static extern IntPtr SetProcessDpiAwarenessContext(IntPtr v);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  public static void InitDpi() {
    // physische Pixel ohne DPI-Virtualisierung (wie Electron: Per-Monitor v2)
    try { if (SetProcessDpiAwarenessContext(new IntPtr(-4)) != IntPtr.Zero) return; } catch (Exception) {}
    try { SetProcessDPIAware(); } catch (Exception) {}
  }
  public static void Embed(IntPtr wnd, IntPtr owner) {
    if (IsZoomed(wnd)) ShowWindow(wnd, 9); // SW_RESTORE
    long st = GetWindowLongPtr(wnd, -16).ToInt64();
    st &= ~(0x40000000L | 0x00C00000L | 0x00040000L | 0x00080000L | 0x00020000L | 0x00010000L); // CHILD, CAPTION, THICKFRAME, SYSMENU, MIN-/MAXIMIZEBOX
    st |= 0x80000000L | 0x04000000L | 0x02000000L; // POPUP, CLIPSIBLINGS, CLIPCHILDREN
    SetWindowLongPtr(wnd, -16, new IntPtr(st));
    long ex = GetWindowLongPtr(wnd, -20).ToInt64();
    ex &= ~(0x00040000L | 0x00000001L | 0x00000100L | 0x00000200L | 0x00000008L); // APPWINDOW, DLGMODALFRAME, WINDOWEDGE, CLIENTEDGE, TOPMOST
    ex |= 0x00000080L; // TOOLWINDOW: kein eigener Taskleisten-Eintrag
    SetWindowLongPtr(wnd, -20, new IntPtr(ex));
    SetWindowLongPtr(wnd, -8, owner); // GWLP_HWNDPARENT = Owner (kein Kindfenster!)
    SetWindowPos(wnd, IntPtr.Zero, 0, 0, 0, 0, 0x0001 | 0x0002 | 0x0004 | 0x0010 | 0x0020); // NOSIZE, NOMOVE, NOZORDER, NOACTIVATE, FRAMECHANGED
  }
  public static void Move(IntPtr h, int x, int y, int w, int hh) {
    SetWindowPos(h, IntPtr.Zero, x, y, Math.Max(w, 1), Math.Max(hh, 1), 0x0040 | 0x0010 | 0x0004); // SHOWWINDOW, NOACTIVATE, NOZORDER
  }
}`;

const PS = `
$ErrorActionPreference = 'Continue'
Add-Type -TypeDefinition @'
${CS}
'@
[MactEmbed]::InitDpi()
[Console]::Out.WriteLine('ready')
while ($true) {
  $line = [Console]::In.ReadLine()
  if ($line -eq $null) { break }
  $p = $line.Split(' ')
  try {
    switch ($p[0]) {
      'find'  { $h = [MactEmbed]::Find([uint32]$p[2], 'TscShellContainerClass'); [Console]::Out.WriteLine("found $($p[1]) $h") }
      'embed' { [MactEmbed]::Embed([IntPtr][Int64]$p[1], [IntPtr][Int64]$p[2]); [Console]::Out.WriteLine("embedded $($p[1])") }
      'move'  { [MactEmbed]::Move([IntPtr][Int64]$p[1], [int]$p[2], [int]$p[3], [int]$p[4], [int]$p[5]) }
      'sized' { [MactEmbed]::Sized([IntPtr][Int64]$p[1]) }
      'hide'  { [void][MactEmbed]::ShowWindow([IntPtr][Int64]$p[1], 0) }
      'focus' { [void][MactEmbed]::SetForegroundWindow([IntPtr][Int64]$p[1]) }
    }
  } catch { [Console]::Out.WriteLine("error $($_.Exception.Message)") }
  [Console]::Out.Flush()
}
`;

let helper = null;

function getHelper() {
  if (helper && !helper.dead) return helper;
  const ps = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const enc = Buffer.from(PS, 'utf16le').toString('base64');
  const proc = spawn(ps, ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', enc], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  const h = { proc, dead: false, waiters: new Map(), buf: '', send: (l) => { if (!h.dead) try { proc.stdin.write(l + '\n'); } catch (_) {} } };
  proc.stdout.setEncoding('utf8');
  proc.stdout.on('data', (d) => {
    h.buf += d;
    let i;
    while ((i = h.buf.indexOf('\n')) >= 0) {
      const line = h.buf.slice(0, i).trim(); h.buf = h.buf.slice(i + 1);
      const [cmd, tag, val] = line.split(' ');
      if (cmd === 'found') { const w = h.waiters.get('f' + tag); if (w) { h.waiters.delete('f' + tag); w(val); } }
      else if (cmd === 'embedded') { const w = h.waiters.get('e' + tag); if (w) { h.waiters.delete('e' + tag); w(true); } }
    }
  });
  proc.stderr.on('data', () => {});
  const die = () => { h.dead = true; for (const w of h.waiters.values()) w(null); h.waiters.clear(); if (helper === h) helper = null; };
  proc.on('exit', die);
  proc.on('error', die);
  helper = h;
  return h;
}

let tagSeq = 0;
const ask = (key, line, ms = 15000) => new Promise((resolve) => {
  const h = getHelper();
  const t = setTimeout(() => { h.waiters.delete(key); resolve(null); }, ms);
  h.waiters.set(key, (v) => { clearTimeout(t); resolve(v); });
  h.send(line);
});

/** Hauptfenster von mstsc (Prozess pid) suchen, bis es erscheint (oder Abbruch/Timeout) */
async function waitForWindow(pid, { timeoutMs = 120000, cancelled = () => false } = {}) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs && !cancelled()) {
    const tag = String(++tagSeq);
    const v = await ask('f' + tag, `find ${tag} ${pid}`, 20000); // erster Aufruf kompiliert den Hilfscode (einige Sekunden)
    if (v && v !== '0') return v;
    await new Promise(r => setTimeout(r, 400));
  }
  return null;
}

async function embed(hwnd, ownerHwnd) { return ask('e' + hwnd, `embed ${hwnd} ${ownerHwnd}`); }
function move(hwnd, r) { getHelper().send(`move ${hwnd} ${Math.round(r.x)} ${Math.round(r.y)} ${Math.round(r.w)} ${Math.round(r.h)}`); }
function sized(hwnd) { getHelper().send(`sized ${hwnd}`); }
function hide(hwnd) { getHelper().send(`hide ${hwnd}`); }
function focus(hwnd) { getHelper().send(`focus ${hwnd}`); }
function shutdown() { if (helper) { try { helper.proc.kill(); } catch (_) {} helper = null; } }

/** HWND des Electron-Fensters als Dezimalzahl (getNativeWindowHandle liefert den Zeiger als Buffer) */
function hwndOf(win) {
  const b = win.getNativeWindowHandle();
  return b.length >= 8 ? b.readBigUInt64LE(0).toString() : String(b.readUInt32LE(0));
}

module.exports = { waitForWindow, embed, move, sized, hide, focus, shutdown, hwndOf, getHelper, PS };
