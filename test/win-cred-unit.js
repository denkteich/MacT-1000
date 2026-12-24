'use strict';
// Test: gespeichertes RDP-Passwort für mstsc hinterlegen (TERMSRV/<host>) – Passwort nur über stdin, nie in der Befehlszeile
const assert = require('assert');
const { EventEmitter } = require('events');
const { storeRdpCredential, rdpUser, CS, PS } = require('../src/win-cred');
const { RdpSession } = require('../src/rdp');

function fakeSpawn(reply) {
  const calls = [];
  const sp = (cmd, args, opts) => {
    const p = new EventEmitter();
    let input = '';
    p.stdin = { write: (d) => { input += d; }, end: () => { calls.push({ cmd, args, opts, input }); setImmediate(() => { p.stdout.emit('data', reply); p.emit('exit', 0); }); } };
    p.stdout = new EventEmitter(); p.stdout.setEncoding = () => {};
    p.kill = () => {};
    return p;
  };
  return { sp, calls };
}
const dec = (l) => Buffer.from(l, 'base64').toString('utf8');

(async () => {
  assert.ok(CS.includes('CredWrite') && CS.includes('c.Type = 1') && PS.includes('-IgnoreWarnings'));
  assert.ok(Buffer.from(PS, 'utf16le').toString('base64').length < 32767, 'Befehlszeile unter dem Windows-Limit');
  assert.strictEqual(rdpUser({ username: 'max', domain: 'FIRMA' }), 'FIRMA\\max');
  assert.strictEqual(rdpUser({ username: 'max@firma.de', domain: 'FIRMA' }), 'max@firma.de');

  const { sp, calls } = fakeSpawn('result 0\r\n');
  const r = await storeRdpCredential({ host: 'srv.firma.de:3390', username: 'max', domain: 'FIRMA', password: 'g3h€im' }, { spawn: sp });
  assert.deepStrictEqual(r, { ok: true });
  const c = calls[0];
  assert.ok(!c.args.join(' ').includes('g3h€im'), 'Passwort nicht in der Befehlszeile');
  const [t, u, p] = c.input.trim().split('\n').map(dec);
  assert.deepStrictEqual([t, u, p], ['TERMSRV/srv.firma.de', 'FIRMA\\max', 'g3h€im']);
  assert.ok(c.opts.windowsHide);

  const f = fakeSpawn('result 1312\r\n');
  assert.deepStrictEqual(await storeRdpCredential({ host: 'h', username: 'u', password: 'p' }, { spawn: f.sp }), { ok: false, error: 'CredWrite-Fehler 1312' });
  assert.strictEqual((await storeRdpCredential({ host: 'h', username: 'u' })).ok, false); // ohne Passwort: nichts tun

  // RdpSession: vor dem Start von mstsc hinterlegen, Meldung im Pane
  const out = [];
  const s = Object.create(RdpSession.prototype);
  Object.assign(s, { emit: (t, d) => { if (t === 'data') out.push(d); }, cfg: { host: 'h', username: 'u', password: 'p' }, env: { storeCredential: async () => ({ ok: true }) } });
  await s.storeMstscCredential();
  assert.ok(s._credStored && /hinterlegt/.test(out.join('')));
  console.log('PASS win-cred: TERMSRV credential via stdin, user with domain, errors, stored before mstsc starts');
})().catch((e) => { console.error(e); process.exit(1); });
