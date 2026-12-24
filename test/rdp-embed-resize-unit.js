'use strict';
// Test: Marvin Mode – Startgröße = Pane-Größe, Auflösung folgt der Pane-Größe (dynamisch bestätigt, sonst Neuverbinden).
// Ohne Windows: der Hilfsprozess (rdp-embed) ist gestubbt.
const assert = require('assert');
const em = require('../src/rdp-embed');
const { RdpSession, sessionSizeFor, rdpFileContent } = require('../src/rdp');
const calls = [];
let sizes = new Set(); // Größen der mstsc-Unterfenster (simuliert)
em.move = (h, r) => calls.push(`move ${r.w}x${r.h}`);
em.hide = () => calls.push('hide');
em.resize = (h, r) => calls.push(`resize ${r.w}x${r.h}`);
em.probe = async (h, w, hh) => { calls.push(`probe ${w}x${hh}`); return sizes.has(`${w}x${hh}`); };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

(async () => {
  assert.deepStrictEqual(sessionSizeFor(1601, 900), { w: 1598, h: 898 });
  assert.deepStrictEqual(sessionSizeFor(50, 50), { w: 200, h: 200 });
  const f = rdpFileContent({ host: 'h', resolution: '1920x1080' }, { embedSize: { w: 1598, h: 898 } });
  assert.ok(/desktopwidth:i:1598/.test(f) && /desktopheight:i:898/.test(f) && /smart sizing:i:0/.test(f) && /dynamic resolution:i:1/.test(f));

  const toScreen = r => ({ x: 0, y: 0, w: r.w * 1.5, h: r.h * 1.5 }); // 150 % Skalierung
  const mk = () => {
    const s = Object.create(RdpSession.prototype);
    Object.assign(s, { hwnd: '7', child: { kill() { calls.push('kill'); } }, emit: () => {}, cfg: { host: 'h' }, env: { toScreen }, sessionSize: sessionSizeFor(1500, 1200) });
    s.launchEmbedded = (rc) => calls.push('launch ' + rc + ' ' + s.sessionSize.w + 'x' + s.sessionSize.h);
    return s;
  };

  // Start: wartet auf die echte Pane-Größe (Rect kommt erst nach dem Öffnen), nimmt nicht die evtl. falsche Messung
  let s = Object.create(RdpSession.prototype);
  Object.assign(s, { emit: () => {}, cfg: { host: 'h' }, env: { toScreen }, rect: null });
  s.launchEmbedded = (rc) => calls.push('launch ' + rc + ' ' + s.sessionSize.w + 'x' + s.sessionSize.h);
  s.startEmbedded({ name: 'mstsc' }, { pxW: 0, pxH: 0 }, { toScreen });
  await sleep(250); s.rect = { x: 0, y: 0, w: 1000, h: 600 }; await sleep(250);
  assert.deepStrictEqual(calls.splice(0), ['launch false 1498x898']);
  // ohne Rect und ohne Messung: 1280×800 statt Mini-Fenster
  s = Object.create(RdpSession.prototype);
  Object.assign(s, { emit: () => {}, cfg: { host: 'h' }, env: { toScreen }, rect: null });
  s.launchEmbedded = (rc) => calls.push('launch ' + rc + ' ' + s.sessionSize.w + 'x' + s.sessionSize.h);
  s.startEmbedded({ name: 'mstsc' }, { pxW: 0, pxH: 0 }, { toScreen }); await sleep(2300);
  assert.deepStrictEqual(calls.splice(0), ['launch false 1280x800']);

  // gleiche Größe (Rundung) → nichts anpassen
  s = mk(); s.embedRect({ x: 0, y: 0, w: 1000, h: 800 }); await sleep(1000);
  assert.deepStrictEqual(calls.splice(0), ['move 1500x1200']);

  // vergrößert, Gegenseite stellt dynamisch um (Unterfenster hat die neue Größe) → kein Neuverbinden
  sizes = new Set(['1798x1348']);
  s.embedRect({ x: 0, y: 0, w: 1100, h: 850 }); s.embedRect({ x: 0, y: 0, w: 1200, h: 900 }); await sleep(3600);
  assert.deepStrictEqual(calls.splice(0), ['move 1650x1275', 'move 1800x1350', 'resize 1800x1350', 'probe 1798x1348', 'probe 1498x1198']);
  assert.deepStrictEqual(s.sessionSize, { w: 1798, h: 1348 });

  // Gegenseite stellt nicht um / nicht feststellbar → Neuverbinden mit neuer Größe
  sizes = new Set();
  s.embedRect({ x: 0, y: 0, w: 1400, h: 1000 }); await sleep(4500);
  assert.deepStrictEqual(calls.splice(0), ['move 2100x1500', 'resize 2100x1500', 'probe 2098x1498', 'probe 1798x1348', 'kill', 'launch true 2098x1498']);
  console.log('PASS rdp-embed resize: start size from pane, confirmed dynamic resolution, reconnect otherwise');
})().catch((e) => { console.error(e); process.exit(1); });
