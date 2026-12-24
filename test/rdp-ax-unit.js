'use strict';
// Test: Marvin Mode über das RDP-Steuerelement – Anmeldung im Pane, Verbindungsdaten, Fenster über dem Pane,
// Auflösung folgt der Pane-Größe (ohne Neuanmeldung), Trennen, Rückfall auf mstsc. Ohne Windows (Steuerelement gestubbt).
const assert = require('assert');
const { EventEmitter } = require('events');
const { RdpSession } = require('../src/rdp');
const { CS, PS } = require('../src/rdp-ax');
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

class FakeAx extends EventEmitter {
  constructor(owner) { super(); this.owner = owner; this.sent = []; FakeAx.last = this; }
  set(n, v) { this.sent.push(`set ${n}=${v}`); }
  connect() { this.sent.push('connect'); }
  move(r) { this.sent.push(`move ${r.w}x${r.h}`); }
  hide() { this.sent.push('hide'); }
  focus() { this.sent.push('focus'); }
  size(w, h) { this.sent.push(`size ${w}x${h}`); }
  quit() { this.sent.push('quit'); }
}

(async () => {
  // Hilfscode: Kernpunkte vorhanden (Auflösung live, sonst Reconnect; Ereignisse; Owner; keine Skriptdatei)
  for (const k of ['UpdateSessionDisplaySettings', '"Reconnect"', 'ClearTextPassword', 'EnableCredSspSupport', 'OnRemoteDesktopSizeChange', 'A0C63C30-F08D-4AB4-907C-34905D770C7D', '8B918B82-7985-4C24-89DF-C33AD2BBFBCD', 'ConnectionPointCookie']) assert.ok(CS.includes(k), k);
  assert.ok(PS(42).includes('[MactRdp]::Run([Int64]42)') && PS(42).includes('-IgnoreWarnings'));

  const out = []; const events = [];
  const emit = (t, p) => { if (t === 'data') out.push(p); else events.push([t, p]); };
  const env = { AxRdp: FakeAx, axDir: require('os').tmpdir(), parentHwnd: () => '4711', toScreen: r => ({ x: r.x, y: r.y, w: r.w * 2, h: r.h * 2 }), scale: () => 1.5 };
  const s = Object.create(RdpSession.prototype);
  Object.assign(s, { emit, cfg: { host: 'srv', domain: 'FIRMA', port: 3389, clipboard: true }, env, closed: false });
  s.launchEmbedded = () => out.push('MSTSC');
  s.startEmbedded({ name: 'mstsc' }, { pxW: 0, pxH: 0 }, env);
  s.embedRect({ x: 0, y: 0, w: 800, h: 500 });
  await sleep(200);
  // Benutzer mit Echo, Passwort ohne Echo; Rücktaste
  assert.match(out.join(''), /Benutzer: $/);
  s.write('maxx'); s.write('\x7f'); s.write('\r');
  assert.match(out.join(""), /maxx\x08 \x08\r\n/);
  await sleep(10);
  assert.match(out.join(''), /Passwort für FIRMA\\max@srv: $/);
  s.write('geheim\r');
  await sleep(10);
  assert.ok(!out.join('').includes('geheim'), 'Passwort wird nicht angezeigt');
  const ax = FakeAx.last;
  assert.strictEqual(ax.owner, '4711');
  ax.emit('line', 'ready', '123 MsRdpClient10');
  assert.deepStrictEqual(ax.sent.slice(0, 14), ['set server=srv', 'set port=3389', 'set user=max', 'set domain=FIRMA', 'set pass=geheim', 'set gateway=', 'set clip=1', 'set drives=0', 'set audio=0', 'set cert=0', 'set admin=0', 'set w=1598', 'set h=998', 'set scale=150']);
  assert.strictEqual(ax.sent[14], 'move 1600x1000'); // erst sichtbar über dem Pane …
  assert.strictEqual(ax.sent[15], 'connect');          // … dann verbinden
  assert.deepStrictEqual(events.shift(), ['status', { rdpEmbed: 'attached' }]);
  ax.emit('line', 'login', '');
  assert.match(out.join(''), /Angemeldet/);

  // Fenster vergrößert (mehrere Schritte) → einmal Auflösung ändern, kein Neustart, keine Anmeldung
  ax.sent.length = 0;
  s.embedRect({ x: 0, y: 0, w: 900, h: 600 }); await sleep(100); s.embedRect({ x: 0, y: 0, w: 1000, h: 700 }); await sleep(1000);
  assert.deepStrictEqual(ax.sent, ['move 1800x1200', 'move 2000x1400', 'size 1998x1398']);
  ax.emit('line', 'size', '1998 1398');
  assert.match(out.join(''), /Auflösung angepasst: 1998×1398/);
  // Fenster verschoben, gleiche Größe → nur verschieben
  ax.sent.length = 0; s.embedRect({ x: 10, y: 10, w: 1000, h: 700 }); await sleep(1000);
  assert.deepStrictEqual(ax.sent, ['move 2000x1400']);
  // Dialog offen → verstecken; Fokus
  ax.sent.length = 0; s.embedRect(null); s.embedFocus();
  assert.deepStrictEqual(ax.sent, ['hide', 'focus']);
  // Gegenseite trennt → Pane zeigt Grund, Steuerelement wird beendet
  ax.emit('line', 'disconnected', '2055 0 ' + Buffer.from('Anmeldung fehlgeschlagen').toString('base64'));
  assert.deepStrictEqual(events.shift(), ['status', { rdpEmbed: 'detached' }]);
  assert.strictEqual(events.shift()[0], 'exit');
  assert.match(out.join(''), /getrennt \(Grund 2055\)[\s\S]*Anmeldung fehlgeschlagen/);
  assert.ok(ax.sent.includes('quit'));

  // Gespeichertes Passwort + Benutzer → keine Abfrage; Steuerelement fehlt → mstsc
  out.length = 0;
  const s2 = Object.create(RdpSession.prototype);
  Object.assign(s2, { emit, cfg: { host: 'h2', username: 'u', password: 'p' }, env, closed: false });
  s2.launchEmbedded = () => out.push('MSTSC');
  s2.rect = { x: 0, y: 0, w: 640, h: 400 };
  s2.startEmbedded({ name: 'mstsc' }, {}, env); await sleep(50);
  assert.ok(!/Passwort für/.test(out.join('')));
  FakeAx.last.emit('line', 'noax', 'Klasse nicht registriert');
  assert.ok(out.includes('MSTSC') && FakeAx.last.sent.includes('quit'));

  // Abbrechen mit Strg+C bei der Abfrage
  out.length = 0; events.length = 0;
  const s3 = Object.create(RdpSession.prototype);
  Object.assign(s3, { emit, cfg: { host: 'h3' }, env, closed: false, rect: { x: 0, y: 0, w: 640, h: 400 } });
  s3.startEmbedded({ name: 'mstsc' }, {}, env); await sleep(50);
  s3.write('\x03'); await sleep(10);
  assert.strictEqual(events.pop()[0], 'exit');
  // Steuerelement lässt sich nicht starten (z. B. spawn wirft) → sichtbar auf mstsc umschalten, nicht hängen
  out.length = 0;
  class ThrowAx { constructor() { throw new Error('spawn E2BIG'); } }
  const s4 = Object.create(RdpSession.prototype);
  Object.assign(s4, { emit, cfg: { host: 'h4', username: 'u', password: 'p' }, env: { ...env, AxRdp: ThrowAx }, closed: false, rect: { x: 0, y: 0, w: 640, h: 400 } });
  s4.launchEmbedded = () => out.push('MSTSC');
  s4.startEmbedded({ name: 'mstsc' }, {}, s4.env); await sleep(50);
  assert.ok(out.includes('MSTSC'), 'Rückfall auf mstsc');
  assert.match(out.join(''), /konnte nicht gestartet werden[\s\S]*E2BIG/);
  // Steuerelement meldet sich nicht → nach Zeitlimit mstsc
  out.length = 0;
  const s5 = Object.create(RdpSession.prototype);
  Object.assign(s5, { emit, cfg: { host: 'h5', username: 'u', password: 'p' }, env: { ...env, axTimeoutMs: 100 }, closed: false, rect: { x: 0, y: 0, w: 640, h: 400 } });
  s5.launchEmbedded = () => out.push('MSTSC');
  s5.startEmbedded({ name: 'mstsc' }, {}, s5.env); await sleep(300);
  assert.ok(out.includes('MSTSC') && FakeAx.last.sent.includes('quit'));
  assert.match(out.join(''), /meldet sich nicht/);

  // echter Startweg (ohne Windows): kurze Befehlszeile, C#-Code als Datei; fehlendes PowerShell → Ende-Ereignis statt Hängen
  const fs = require('fs'), os = require('os'), path = require('path');
  const { AxRdp, PS: PS2 } = require('../src/rdp-ax');
  const encLen = Buffer.from(PS2('123456', 'C:\\Users\\x\\AppData\\Roaming\\MacT-1000\\rdp\\MactRdp.cs'), 'utf16le').toString('base64').length;
  assert.ok(encLen < 4000, 'Befehlszeile weit unter 32767 Zeichen: ' + encLen);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mact-ax-'));
  const oldRoot = process.env.SystemRoot; process.env.SystemRoot = path.join(tmp, 'nowin');
  const real = new AxRdp('1', tmp);
  const ended = await new Promise(r => real.on('exit', (c, e) => r({ c, e })));
  process.env.SystemRoot = oldRoot;
  assert.ok(ended.c !== 0);
  assert.ok(fs.readFileSync(path.join(tmp, 'MactRdp.cs'), 'utf8').includes('UpdateSessionDisplaySettings'));
  fs.rmSync(tmp, { recursive: true, force: true });

  console.log('PASS rdp-ax: login prompt in pane, control settings, resolution follows pane without new login, disconnect, mstsc fallback');
})().catch((e) => { console.error(e); process.exit(1); });
