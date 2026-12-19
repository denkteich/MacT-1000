'use strict';
/**
 * Marvin Mode (ab 1.9.14): RDP über das Remotedesktop-ActiveX-Steuerelement von Windows (mstscax.dll,
 * MsRdpClient10/9NotSafeForScripting) statt über mstsc.exe.
 *
 * Warum: mstsc.exe lässt sich von außen nicht dazu bringen, die Auflösung der Sitzung an eine neue
 * Fenstergröße anzupassen; ein Neustart von mstsc verlangt eine neue Anmeldung. Das Steuerelement
 * kann beides direkt:
 *   - UpdateSessionDisplaySettings: Auflösung ohne Neuverbinden ändern (Server ab Windows 8.1 / 2012 R2)
 *   - Reconnect(w, h): sonst mit neuer Auflösung neu verbinden – mit den zwischengespeicherten
 *     Anmeldedaten, also ohne erneute Anmeldung
 *
 * Pro RDP-Sitzung läuft ein eigener PowerShell-Prozess (STA, WinForms-Nachrichtenschleife), der das
 * Steuerelement in einem rahmenlosen Fenster hostet. Das Fenster gehört (Owner) zum MacT-1000-Fenster
 * und liegt genau über dem Pane. Gestartet mit -EncodedCommand (keine Skriptdatei → nicht von der
 * PowerShell-Ausführungsrichtlinie betroffen).
 *
 * Befehle (stdin, eine Zeile je Befehl):
 *   set <name> <base64>        Verbindungsdaten (server, port, user, domain, pass, gateway, clip, drives,
 *                              audio, cert, admin, w, h, scale)
 *   connect                    verbinden
 *   move <x> <y> <w> <h>       Fenster an diese Stelle (Bildschirm-Pixel) und anzeigen
 *   hide | focus
 *   size <w> <h>               Auflösung ändern (dynamisch, sonst Reconnect ohne Anmeldung)
 *   quit
 * Meldungen (stdout):
 *   ready <hwnd> <klasse> | noax <grund> | connecting | connected | login
 *   size <w> <h> (Gegenseite hat die Auflösung übernommen) | dynamic <w> <h> | reconnect <w> <h> <status>
 *   disconnected <grund> <erweitert> <base64-beschreibung> | log <text> | error <text>
 */
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');

const CS = `
using System;
using System.ComponentModel;
using System.Drawing;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Forms;

[ComImport, Guid("336D5562-EFA8-482E-8CB3-C5C0FC7A7DB6"), InterfaceType(ComInterfaceType.InterfaceIsIDispatch)]
public interface IMactTscEvents {
  [DispId(1)] void OnConnecting();
  [DispId(2)] void OnConnected();
  [DispId(3)] void OnLoginComplete();
  [DispId(4)] void OnDisconnected(int discReason);
  [DispId(10)] void OnFatalError(int errorCode);
  [DispId(12)] void OnRemoteDesktopSizeChange(int width, int height);
}

[ClassInterface(ClassInterfaceType.None), ComVisible(true)]
public class MactTscSink : IMactTscEvents {
  public void OnConnecting() { MactRdp.Ev("connecting"); }
  public void OnConnected() { MactRdp.Ev("connected"); }
  public void OnLoginComplete() { MactRdp.OnLogin(); }
  public void OnDisconnected(int r) { MactRdp.OnDisc(r); }
  public void OnFatalError(int e) { MactRdp.Ev("error fatal " + e); }
  public void OnRemoteDesktopSizeChange(int w, int h) { MactRdp.OnSize(w, h); }
}

public class MactRdpHost : AxHost {
  public MactRdpHost(string clsid) : base(clsid) {}
  public object Ocx { get { return GetOcx(); } }
}

public static class MactRdp {
  [DllImport("user32.dll", EntryPoint = "SetWindowLongPtrW")] static extern IntPtr SetWindowLongPtr(IntPtr h, int i, IntPtr v);
  [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int w, int hh, uint f);
  [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr h, int c);
  [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr v);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern bool SetProcessDPIAware();

  static Form form; static MactRdpHost ax; static object ocx; static string axClass = "";
  static readonly System.Collections.Generic.Dictionary<string, string> cfg = new System.Collections.Generic.Dictionary<string, string>();
  static bool loggedIn, wasConnected, reported, quitting;
  static int curW, curH, reqW, reqH, discSeq, sizeSeq;
  static bool discPending;
  static AxHost.ConnectionPointCookie cookie; // Verweis halten, sonst trennt der GC die Ereignisse
  static DateTime lastReconnect = DateTime.MinValue;
  static readonly object outLock = new object();

  public static void Out(string s) { lock (outLock) { Console.Out.WriteLine(s); Console.Out.Flush(); } }
  public static void Ev(string s) { Out(s); }
  static string B64(string s) { return Convert.ToBase64String(Encoding.UTF8.GetBytes(s ?? "")); }
  static string Cfg(string k, string d) { string v; return cfg.TryGetValue(k, out v) ? v : d; }
  static int CfgInt(string k, int d) { int v; return int.TryParse(Cfg(k, ""), out v) ? v : d; }

  // spätes Binden über IDispatch – jede Eigenschaft einzeln, Fehler werden nur protokolliert
  static object Get(object o, string n) { if (o == null) return null; try { return o.GetType().InvokeMember(n, BindingFlags.GetProperty, null, o, null); } catch (Exception) { return null; } }
  static bool Set(object o, string n, object v) {
    if (o == null) return false;
    try { o.GetType().InvokeMember(n, BindingFlags.SetProperty, null, o, new object[] { v }); return true; }
    catch (Exception e) { Out("log " + n + ": " + Inner(e)); return false; }
  }
  static object Call(object o, string n, params object[] a) { return o.GetType().InvokeMember(n, BindingFlags.InvokeMethod, null, o, a); }
  static string Inner(Exception e) { while (e.InnerException != null) e = e.InnerException; return e.Message.Replace("\\r", " ").Replace("\\n", " "); }
  static object First(object o, params string[] names) { foreach (string n in names) { object r = Get(o, n); if (r != null) return r; } return null; }

  public static void Run(long owner) {
    try { if (!SetProcessDpiAwarenessContext(new IntPtr(-4))) SetProcessDPIAware(); } catch (Exception) { try { SetProcessDPIAware(); } catch (Exception) {} }
    Application.EnableVisualStyles();
    form = new Form();
    form.FormBorderStyle = FormBorderStyle.None;
    form.ShowInTaskbar = false;
    form.StartPosition = FormStartPosition.Manual;
    form.Bounds = new Rectangle(-32000, -32000, 800, 600);
    form.BackColor = Color.Black;
    form.Text = "MacT-1000 RDP";
    IntPtr fh = form.Handle;
    SetWindowLongPtr(fh, -8, new IntPtr(owner)); // GWLP_HWNDPARENT: Owner = MacT-1000-Fenster
    string[][] classes = new string[][] {
      new string[] { "A0C63C30-F08D-4AB4-907C-34905D770C7D", "MsRdpClient10" },
      new string[] { "8B918B82-7985-4C24-89DF-C33AD2BBFBCD", "MsRdpClient9" } };
    string why = "";
    foreach (string[] c in classes) {
      try {
        MactRdpHost a = new MactRdpHost(c[0]);
        ((ISupportInitialize)a).BeginInit();
        a.Dock = DockStyle.Fill;
        form.Controls.Add(a);
        ((ISupportInitialize)a).EndInit();
        IntPtr ah = a.Handle;
        object o = a.Ocx;
        if (o != null) { ax = a; ocx = o; axClass = c[1]; break; }
        form.Controls.Remove(a);
      } catch (Exception e) { why = Inner(e); }
    }
    if (ocx == null) { Out("noax " + (why == "" ? "Steuerelement nicht verfügbar" : why)); return; }
    try { cookie = new AxHost.ConnectionPointCookie(ocx, new MactTscSink(), typeof(IMactTscEvents)); }
    catch (Exception e) { Out("log Ereignisse nicht verfügbar: " + Inner(e)); }
    Out("ready " + fh.ToInt64() + " " + axClass);
    System.Windows.Forms.Timer poll = new System.Windows.Forms.Timer();
    poll.Interval = 1500;
    poll.Tick += delegate { Poll(); };
    poll.Start();
    Thread t = new Thread(delegate () {
      string line;
      while ((line = Console.In.ReadLine()) != null) {
        string l = line;
        try { form.BeginInvoke((MethodInvoker)delegate { Cmd(l); }); } catch (Exception) {}
      }
      try { form.BeginInvoke((MethodInvoker)delegate { Quit(); }); } catch (Exception) { Environment.Exit(0); }
    });
    t.IsBackground = true;
    t.Start();
    Application.Run();
  }

  static void Cmd(string line) {
    string[] p = line.Split(' ');
    try {
      switch (p[0]) {
        case "set": cfg[p[1]] = p.Length > 2 ? Encoding.UTF8.GetString(Convert.FromBase64String(p[2])) : ""; break;
        case "connect": Connect(); break;
        case "move":
          SetWindowPos(form.Handle, IntPtr.Zero, int.Parse(p[1]), int.Parse(p[2]), Math.Max(int.Parse(p[3]), 1), Math.Max(int.Parse(p[4]), 1), 0x0040 | 0x0010 | 0x0004); // SHOWWINDOW, NOACTIVATE, NOZORDER
          break;
        case "hide": ShowWindow(form.Handle, 0); break;
        case "focus": SetForegroundWindow(form.Handle); if (ax != null) ax.Focus(); break;
        case "size": SizeTo(int.Parse(p[1]), int.Parse(p[2])); break;
        case "quit": Quit(); break;
      }
    } catch (Exception e) { Out("error " + p[0] + ": " + Inner(e)); }
  }

  static void Connect() {
    // Das Steuerelement verbindet nur zuverlässig in einem sichtbaren Fenster (notfalls außerhalb des Bildschirms)
    if (!IsWindowVisible(form.Handle)) ShowWindow(form.Handle, 4); // SW_SHOWNOACTIVATE
    int w = CfgInt("w", 1280), h = CfgInt("h", 800);
    curW = w; curH = h;
    Set(ocx, "Server", Cfg("server", ""));
    if (Cfg("user", "") != "") Set(ocx, "UserName", Cfg("user", ""));
    if (Cfg("domain", "") != "") Set(ocx, "Domain", Cfg("domain", ""));
    Set(ocx, "DesktopWidth", w);
    Set(ocx, "DesktopHeight", h);
    Set(ocx, "ColorDepth", 32);
    object adv = First(ocx, "AdvancedSettings9", "AdvancedSettings8", "AdvancedSettings7", "AdvancedSettings6", "AdvancedSettings5", "AdvancedSettings2");
    Set(adv, "RDPPort", CfgInt("port", 3389));
    if (Cfg("pass", "") != "") Set(adv, "ClearTextPassword", Cfg("pass", ""));
    Set(adv, "EnableCredSspSupport", true);
    Set(adv, "SmartSizing", false);
    Set(adv, "RedirectClipboard", Cfg("clip", "1") == "1");
    Set(adv, "RedirectDrives", Cfg("drives", "0") == "1");
    Set(adv, "AuthenticationLevel", Cfg("cert", "0") == "1" ? 0 : 2);
    if (Cfg("admin", "0") == "1") Set(adv, "ConnectToAdministerServer", true);
    Set(adv, "EnableAutoReconnect", true);
    Set(adv, "GrabFocusOnConnect", false);
    object sec = First(ocx, "SecuredSettings3", "SecuredSettings2");
    Set(sec, "KeyboardHookMode", 1); // Windows-Tastenkombinationen an die Gegenseite
    Set(sec, "AudioRedirectionMode", Cfg("audio", "0") == "1" ? 0 : 2);
    if (Cfg("gateway", "") != "") {
      object ts = First(ocx, "TransportSettings4", "TransportSettings3", "TransportSettings2", "TransportSettings");
      Set(ts, "GatewayHostname", Cfg("gateway", ""));
      Set(ts, "GatewayUsageMethod", 1);
      Set(ts, "GatewayProfileUsageMethod", 1);
      Set(ts, "GatewayCredSharing", 1);
    }
    Call(ocx, "Connect");
  }

  public static void OnLogin() {
    loggedIn = true; wasConnected = true;
    Out("login");
    // Skalierung (z. B. 150 %) wie mstsc an die Gegenseite geben – nur wenn sie das kann, sonst egal
    int scale = CfgInt("scale", 100);
    if (scale > 100) { try { Update(curW, curH, scale); } catch (Exception) {} }
  }
  public static void OnSize(int w, int h) {
    curW = w; curH = h;
    Out("size " + w + " " + h);
  }
  public static void OnDisc(int reason) {
    // Bei einem Reconnect kann kurz „getrennt“ gemeldet werden – erst nach einer Pause prüfen
    int my = ++discSeq;
    discPending = true;
    System.Windows.Forms.Timer t = new System.Windows.Forms.Timer();
    t.Interval = (DateTime.Now - lastReconnect).TotalSeconds < 20 ? 6000 : 1500;
    t.Tick += delegate {
      t.Stop(); t.Dispose();
      if (my != discSeq) return;
      discPending = false;
      if (reported || quitting) return;
      if (IsConnected()) return;
      Report(reason);
    };
    t.Start();
  }
  static bool IsConnected() { object c = Get(ocx, "Connected"); try { return c != null && Convert.ToInt32(c) != 0; } catch (Exception) { return false; } }
  static void Report(int reason) {
    if (reported) return;
    reported = true;
    int ext = 0; string desc = "";
    try { ext = Convert.ToInt32(Get(ocx, "ExtendedDisconnectReason")); } catch (Exception) {}
    try { desc = Convert.ToString(Call(ocx, "GetErrorDescription", (uint)reason, (uint)ext)); } catch (Exception) {}
    Out("disconnected " + reason + " " + ext + " " + B64(desc));
  }
  static void Poll() {
    if (ocx == null || quitting || reported) return;
    bool c = IsConnected();
    if (c) { wasConnected = true; return; }
    // Fallback, falls die Ereignisse nicht ankommen: Verbindung weg, ohne dass „getrennt“ gemeldet wurde
    if (wasConnected && !discPending && (DateTime.Now - lastReconnect).TotalSeconds > 20) { wasConnected = false; OnDisc(0); }
  }

  static uint Mm(int px, int scale) { return (uint)Math.Max(10, Math.Round(px * 25.4 / (96.0 * scale / 100.0))); }
  static void Update(int w, int h, int scale) {
    Call(ocx, "UpdateSessionDisplaySettings", (uint)w, (uint)h, Mm(w, scale), Mm(h, scale), (uint)0, (uint)scale, (uint)100);
  }
  static void SizeTo(int w, int h) {
    if (w == curW && h == curH) return;
    reqW = w; reqH = h;
    if (!loggedIn && !IsConnected()) { Set(ocx, "DesktopWidth", w); Set(ocx, "DesktopHeight", h); curW = w; curH = h; return; }
    int scale = CfgInt("scale", 100);
    try {
      Update(w, h, scale);
      Out("dynamic " + w + " " + h);
      int my = ++sizeSeq;
      System.Windows.Forms.Timer t = new System.Windows.Forms.Timer();
      t.Interval = 4000;
      t.Tick += delegate {
        t.Stop(); t.Dispose();
        if (my != sizeSeq || quitting || reported) return;
        if (curW == reqW && curH == reqH) return; // Gegenseite hat umgestellt
        DoReconnect(reqW, reqH);
      };
      t.Start();
    } catch (Exception e) {
      Out("log dynamische Auflösung nicht möglich: " + Inner(e));
      DoReconnect(w, h);
    }
  }
  static void DoReconnect(int w, int h) {
    lastReconnect = DateTime.Now;
    try { object r = Call(ocx, "Reconnect", (uint)w, (uint)h); curW = w; curH = h; Out("reconnect " + w + " " + h + " " + Convert.ToString(r)); }
    catch (Exception e) { Out("error reconnect: " + Inner(e)); }
  }
  static void Quit() {
    if (quitting) return;
    quitting = true;
    try { if (IsConnected()) Call(ocx, "Disconnect"); } catch (Exception) {}
    System.Windows.Forms.Timer t = new System.Windows.Forms.Timer();
    t.Interval = 800;
    t.Tick += delegate { Environment.Exit(0); };
    t.Start();
  }
}`;

// Der C#-Code liegt in einer Datei und wird von einem kurzen Startbefehl geladen. Als -EncodedCommand
// wäre er zu lang: Windows erlaubt höchstens 32767 Zeichen Befehlszeile (1.9.14 scheiterte genau daran).
// Eine .cs-Datei ist kein PowerShell-Skript, die Ausführungsrichtlinie gilt dafür nicht.
const psQuote = (p) => "'" + String(p).replace(/'/g, "''") + "'";
const PS = (ownerHwnd, csFile) => `
$ErrorActionPreference = 'Stop'
try {
  Add-Type -IgnoreWarnings -ReferencedAssemblies System.Windows.Forms, System.Drawing -TypeDefinition ([IO.File]::ReadAllText(${psQuote(csFile)}))
} catch { [Console]::Out.WriteLine('noax ' + $_.Exception.Message.Replace([char]10, ' ').Replace([char]13, ' ')); exit 3 }
[MactRdp]::Run([Int64]${Number(ownerHwnd) || 0})
`;

const b64 = (s) => Buffer.from(String(s == null ? '' : s), 'utf8').toString('base64');

/** Ein RDP-Steuerelement in einem eigenen Prozess; Ereignisse: ready, noax, line(cmd, args), exit */
class AxRdp extends EventEmitter {
  /** @param ownerHwnd Fenster von MacT-1000; @param dir Ordner für den C#-Code (userData/rdp) */
  constructor(ownerHwnd, dir) {
    super();
    this.dead = false;
    const ps = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    try {
      const d = dir || os.tmpdir();
      fs.mkdirSync(d, { recursive: true });
      const csFile = path.join(d, 'MactRdp.cs');
      fs.writeFileSync(csFile, CS, 'utf8');
      const enc = Buffer.from(PS(ownerHwnd, csFile), 'utf16le').toString('base64');
      this.proc = spawn(ps, ['-NoLogo', '-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', enc], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (e) {
      // spawn wirft manche Fehler direkt (z. B. zu lange Befehlszeile) – als Ende melden statt still zu hängen
      this.proc = null;
      setImmediate(() => { this.dead = true; this.emit('exit', -1, e.message); });
      return;
    }
    let buf = '';
    this.proc.stdout.setEncoding('utf8');
    this.proc.stdout.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).replace(/\r$/, ''); buf = buf.slice(i + 1);
        if (!line) continue;
        const sp = line.indexOf(' ');
        const cmd = sp < 0 ? line : line.slice(0, sp), rest = sp < 0 ? '' : line.slice(sp + 1);
        this.emit('line', cmd, rest);
      }
    });
    let err = '';
    this.proc.stderr.setEncoding('utf8');
    this.proc.stderr.on('data', (d) => { err = (err + d).slice(-2000); });
    const die = (code) => { if (this.dead) return; this.dead = true; this.emit('exit', code, err.trim()); };
    this.proc.on('exit', die);
    this.proc.on('error', (e) => { err += e.message; die(-1); });
  }
  send(line) { if (!this.dead && this.proc) try { this.proc.stdin.write(line + '\n'); } catch (_) {} }
  set(name, value) { this.send(`set ${name} ${b64(value)}`); }
  move(r) { this.send(`move ${Math.round(r.x)} ${Math.round(r.y)} ${Math.round(r.w)} ${Math.round(r.h)}`); }
  hide() { this.send('hide'); }
  focus() { this.send('focus'); }
  size(w, h) { this.send(`size ${Math.round(w)} ${Math.round(h)}`); }
  connect() { this.send('connect'); }
  quit() {
    if (this.dead || !this.proc) return;
    this.send('quit');
    setTimeout(() => { if (!this.dead) try { this.proc.kill(); } catch (_) {} }, 2500);
  }
}

module.exports = { AxRdp, CS, PS, b64, psQuote };
