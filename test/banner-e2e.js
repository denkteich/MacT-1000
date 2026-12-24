'use strict';
/* E2E: Banner vor dem Login bestätigen als Makro
 * - Session-Editor: Vorgabe Palo Alto, manuell, „beim ersten Verbinden aufzeichnen“, „Makro bearbeiten…“
 * - Banner-Makro läuft beim Verbinden (echter Telnet-Server im Test), danach „Makro nach dem Verbinden“
 * - Aufzeichnung beim ersten Verbinden → Makro unter Makros, in der Session hinterlegt, beim nächsten Verbinden automatisch
 * - Umwandlung der Banner-Auto-Antworten aus 1.9.16 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const path = require('node:path');
const { app } = require('electron');
app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), 'mact-banner-')));
process.env.MACT_UPDATE_DELAY = '600000';
const shots = process.env.MACT_SHOTS || '';
const noop = () => {};
const pty = require.resolve('node-pty');
require.cache[pty] = { id: pty, filename: pty, loaded: true, exports: { spawn: () => ({ onData: noop, onExit: noop, resize: noop, write: noop, kill: noop }) } };

const PA = 'Do you accept and acknowledge the statement above ? (yes/no) :';
// Telnet-Testserver: schickt je nach Modus ein Banner, antwortet nach der Bestätigung mit einem Prompt
const srv = { banner: '', answer: '', log: [], conns: 0 };
const server = net.createServer((sock) => {
  srv.conns++;
  const rec = { data: '' };
  srv.log.push(rec);
  let confirmed = false;
  sock.write('Legal notice: authorized use only.\r\n' + srv.banner);
  sock.on('data', (b) => {
    rec.data += b.toString('latin1');
    if (!confirmed && rec.data.includes(srv.answer + '\r\n')) { confirmed = true; sock.write('\r\nfw01> '); }
    if (rec.data.endsWith('show clock\r\n')) sock.write('\r\n12:00:00\r\nfw01> ');
  });
  sock.on('error', noop);
});

app.on('browser-window-created', (_event, win) => {
  win.webContents.once('did-finish-load', async () => {
    const js = code => win.webContents.executeJavaScript(code);
    const wait = async (code, n = 80) => { for (let i = 0; i < n; i++) { if (await js(`!!(${code})`)) return; await new Promise(r => setTimeout(r, 75)); } throw new Error('timeout: ' + code); };
    const waitFor = async (fn, what, n = 100) => { for (let i = 0; i < n; i++) { if (fn()) return; await new Promise(r => setTimeout(r, 75)); } throw new Error('timeout: ' + what); };
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    const shot = async (name) => { if (!shots) return; await sleep(250); fs.writeFileSync(path.join(shots, name + '.png'), (await win.webContents.capturePage()).toPNG()); };
    const click = (label) => js(`(() => { const b = [...document.querySelectorAll('#modal-root > .modal-backdrop:last-child .modal-foot .btn')].find(b => b.textContent === ${JSON.stringify(label)}); if (!b) throw new Error('Knopf fehlt: ' + ${JSON.stringify(label)}); b.click(); })()`);
    const top = (sel) => `document.querySelector('#modal-root > .modal-backdrop:last-child ${sel}')`;
    const optTexts = () => js(`[...${top('[data-banner-preset]')}.options].map(o => o.textContent)`);
    const choose = (value) => js(`(() => { const s = ${top('[data-banner-preset]')}; s.value = ${JSON.stringify(value)}; s.dispatchEvent(new Event('change')); })()`);
    const setField = (name, v) => js(`(() => { const i = ${top(`[name=${name}]`)}; i.value = ${JSON.stringify(v)}; i.dispatchEvent(new Event('input')); i.dispatchEvent(new Event('change')); })()`);
    const paneOf = (id) => `[...S.panes.values()].find(p => p.cfg && p.cfg.id === ${JSON.stringify(id)})`;
    try {
      await new Promise(r => server.listen(0, '127.0.0.1', r));
      const port = server.address().port;
      await wait(`typeof S !== 'undefined' && S.tabs.length > 0`);

      // 1) Dropdown: Palo Alto als Vorgabe, manuell, aufzeichnen; RDP hat keinen Banner-Bereich
      await js(`newSessionDialog('telnet')`);
      await wait(top('[data-banner-preset]'));
      const opts = await optTexts();
      assert.equal(opts[0], '– keine –');
      assert.match(opts[1], /^Palo Alto: Do you accept/);
      assert.deepEqual(opts.slice(-2), ['Manuell eingeben…', 'Beim ersten Verbinden aufzeichnen…']);
      assert.equal(await js(`${top('input[name=bannerPrompt]')}.closest('.grid2').hidden`), true);
      assert.equal(await js(`${top('[data-banner-edit]')}.hidden`), true);
      await setField('host', '127.0.0.1'); await setField('port', String(port)); await setField('name', 'PA FW');
      await choose('preset:paloalto');
      assert.equal(await js(`${top('[data-banner-edit]')}.hidden`), false);
      assert.match(await js(`${top('.banner-info')}.textContent`), /Banner: Palo Alto/);
      await shot('banner-1-editor');
      await click('Speichern');
      await wait(`S.sessions.some(s => s.name === 'PA FW')`);
      const pa = await js(`S.sessions.find(s => s.name === 'PA FW')`);
      const paMac = await js(`S.settings.macros.find(m => m.id === ${JSON.stringify(pa.bannerMacroId)})`);
      assert.ok(paMac, 'Banner-Makro angelegt');
      assert.equal(paMac.name, 'Banner: Palo Alto'); assert.equal(paMac.banner, true); assert.equal(paMac.preset, 'paloalto');
      assert.deepEqual(paMac.steps.map(s => s.t), ['expect', 'send']);
      assert.equal(paMac.steps[0].pattern, PA); assert.equal(paMac.steps[0].loose, true);
      assert.equal(paMac.steps[1].text, 'yes'); assert.equal(paMac.steps[1].enter, true);
      assert.equal(pa.banner, undefined);
      assert.equal((await js(`S.settings.triggers || []`)).length, 0, 'keine Auto-Antwort mehr');
      // Vorgabe wiederverwenden statt doppelt anlegen
      await js(`newSessionDialog('ssh')`);
      await wait(top('[data-banner-preset]'));
      assert.equal(await js(`[...${top('[data-banner-preset]')}.options].filter(o => o.textContent.startsWith('Palo Alto')).length`), 1);
      assert.equal(await js(`[...${top('[data-banner-preset]')}.options][1].value`), 'mac:' + pa.bannerMacroId);
      await js(`${top('.x')}.click()`);
      await js(`newSessionDialog('rdp')`); await sleep(200);
      assert.equal(await js(`!!document.querySelector('.modal [data-banner-preset]')`), false);
      await js(`document.querySelector('.modal .x').click()`);

      // 2) Verbinden: Banner-Makro beantwortet die Abfrage (umbrochen, andere Abstände), danach „Makro nach dem Verbinden“
      await js(`(async () => { const m = { id: 'mac_after', name: 'Uhrzeit', steps: [{ t: 'expect', pattern: 'fw01>', regex: false, timeout: 15, onTimeout: 'abort' }, { t: 'send', text: 'show clock', enter: true }] };
        await saveSettings({ macros: [...S.settings.macros, m] });
        const s = S.sessions.find(x => x.name === 'PA FW'); s.macroId = 'mac_after'; await persistSessions(); })()`);
      srv.banner = 'Do you accept and acknowledge the\r\nstatement above ?  (yes/no) : '; srv.answer = 'yes';
      await js(`openSaved(S.sessions.find(s => s.name === 'PA FW'), 'tab')`);
      await waitFor(() => srv.log.length === 1 && srv.log[0].data.includes('yes\r\n'), 'Banner beantwortet');
      await waitFor(() => srv.log[0].data.includes('show clock\r\n'), 'Makro nach dem Verbinden');
      assert.ok(srv.log[0].data.indexOf('yes\r\n') < srv.log[0].data.indexOf('show clock'));
      await wait(`!${paneOf(pa.id)}.macroRun`);

      // 3) Unter Makros sichtbar
      await js(`macroManager()`);
      await wait(top('.macro-row'));
      const rows = await js(`[...document.querySelectorAll('.modal .macro-row')].map(r => r.textContent)`);
      assert.ok(rows.some(t => t.includes('Banner: Palo Alto') && t.includes('Banner-Makro in 1 Session')), rows.join(' / '));
      await shot('banner-2-macros');
      await js(`${top('.x')}.click()`);

      // 4) Beim ersten Verbinden aufzeichnen
      await js(`newSessionDialog('telnet')`);
      await wait(top('[data-banner-preset]'));
      await setField('host', '127.0.0.1'); await setField('port', String(port)); await setField('name', 'Konsole');
      await choose('record');
      assert.match(await js(`${top('.banner-info')}.textContent`), /Beim nächsten Verbinden startet die Aufzeichnung/);
      await click('Speichern');
      await wait(`S.sessions.some(s => s.name === 'Konsole')`);
      const ko = await js(`S.sessions.find(s => s.name === 'Konsole')`);
      assert.equal(ko.bannerRecord, true); assert.equal(ko.bannerMacroId, undefined);
      srv.banner = 'Accept terms? [y/n] '; srv.answer = 'y';
      await js(`openSaved(S.sessions.find(s => s.name === 'Konsole'), 'tab')`);
      await wait(`REC.pane && REC.pane.cfg.id === ${JSON.stringify(ko.id)} && REC.banner`);
      await waitFor(() => srv.log.length === 2, 'zweite Verbindung');
      await wait(`${paneOf(ko.id)}.state === 'running' && ${paneOf(ko.id)}.term.buffer.active.getLine(${paneOf(ko.id)}.term.buffer.active.baseY + ${paneOf(ko.id)}.term.buffer.active.cursorY).translateToString(true).includes('[y/n]')`);
      await sleep(150);
      await js(`(() => { const p = ${paneOf(ko.id)}; p.handleInput('y'); p.handleInput('\\r'); })()`);
      await waitFor(() => srv.log[1].data.includes('y\r\n'), 'Antwort von Hand');
      await sleep(200);
      await js(`stopRecording()`);
      await wait(top('.macro-form'));
      assert.equal(await js(`${top('input[name=name]')}.value`), 'Banner: Konsole');
      assert.ok(!(await js(`[...document.querySelectorAll('#modal-root > .modal-backdrop:last-child .modal-foot .btn')].some(b => b.textContent === 'Speichern & ausführen')`)));
      await shot('banner-3-recorded');
      await click('Speichern');
      await wait(`S.sessions.find(s => s.name === 'Konsole').bannerMacroId`);
      const ko2 = await js(`S.sessions.find(s => s.name === 'Konsole')`);
      assert.equal(ko2.bannerRecord, undefined);
      const rec = await js(`S.settings.macros.find(m => m.id === ${JSON.stringify(ko2.bannerMacroId)})`);
      assert.equal(rec.banner, true);
      assert.deepEqual(rec.steps.map(s => s.t), ['expect', 'send']);
      assert.ok(rec.steps[0].pattern.endsWith('[y/n]'), rec.steps[0].pattern);
      assert.equal(rec.steps[0].timeout, 120); assert.equal(rec.steps[0].loose, true);
      assert.equal(rec.steps[1].text, 'y');
      assert.equal((await js(`api.getSessions()`)).find(s => s.name === 'Konsole').bannerMacroId, rec.id);
      // neu verbinden → das aufgezeichnete Makro antwortet selbst
      await js(`${paneOf(ko.id)}.restart()`);
      await waitFor(() => srv.log.length === 3 && srv.log[2].data.includes('y\r\n'), 'aufgezeichnetes Makro antwortet');
      assert.equal(await js(`!!REC.pane`), false, 'keine neue Aufzeichnung');

      // 5) Im Session-Editor bearbeiten: Makro-Editor liegt darüber, Esc schließt nur ihn, Änderung landet im Makro
      await js(`editSession(S.sessions.find(s => s.name === 'Konsole'))`);
      await wait(top('[data-banner-preset]'));
      assert.equal(await js(`${top('[data-banner-preset]')}.value`), 'mac:' + rec.id);
      await js(`${top('[data-banner-edit]')}.click()`);
      await wait(`document.querySelectorAll('#modal-root > .modal-backdrop').length === 2 && ${top('.macro-form')}`);
      await js(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
      await wait(`document.querySelectorAll('#modal-root > .modal-backdrop').length === 1`);
      assert.ok(await js(`!!${top('[data-banner-preset]')}`), 'Session-Editor bleibt offen');
      await js(`${top('[data-banner-edit]')}.click()`);
      await wait(`document.querySelectorAll('#modal-root > .modal-backdrop').length === 2`);
      await js(`(() => { const i = ${top('.macro-step.send input.grow')}; i.value = 'Y'; i.dispatchEvent(new Event('input')); })()`);
      await shot('banner-4-edit-in-session');
      await click('Speichern');
      await wait(`document.querySelectorAll('#modal-root > .modal-backdrop').length === 1`);
      await wait(`S.settings.macros.find(m => m.id === ${JSON.stringify(rec.id)}).steps[1].text === 'Y'`);
      assert.match(await js(`${top('[data-banner-preset]')}.selectedOptions[0].textContent`), /→ Y/);
      await click('Speichern');
      await wait(`!document.querySelector('#modal-root > .modal-backdrop')`);
      assert.equal(await js(`S.sessions.find(s => s.name === 'Konsole').bannerMacroId`), rec.id);

      // 6) Manuelle Eingabe → neues Banner-Makro, danach als Vorgabe im Dropdown
      await js(`newSessionDialog('ssh')`);
      await wait(top('[data-banner-preset]'));
      await setField('host', 'sw01'); await setField('name', 'Switch');
      await choose('manual');
      await setField('bannerPrompt', 'Press any key to continue'); await setField('bannerAnswer', ' ');
      await click('Speichern');
      await wait(`S.sessions.some(s => s.name === 'Switch' && s.bannerMacroId)`);
      const sw = await js(`S.sessions.find(s => s.name === 'Switch')`);
      const swMac = await js(`S.settings.macros.find(m => m.id === ${JSON.stringify(sw.bannerMacroId)})`);
      assert.equal(swMac.name, 'Banner: Switch'); assert.equal(swMac.steps[0].pattern, 'Press any key to continue');
      await js(`newSessionDialog('serial')`);
      await wait(top('[data-banner-preset]'));
      const opts2 = await optTexts();
      assert.ok(opts2.some(o => o === 'Switch: Press any key to continue →   ⏎'), opts2.join(' | '));
      assert.ok(opts2.some(o => o.startsWith('Konsole: ')), opts2.join(' | '));
      await js(`${top('.x')}.click()`);

      // 7) Makro löschen → Zuordnung in der Session entfällt
      await js(`macroManager()`);
      await wait(top('.macro-row'));
      await js(`[...document.querySelectorAll('.modal .macro-row')].find(r => r.textContent.includes('Banner: Switch')).querySelectorAll('button')[3].click()`);
      await wait(`document.querySelectorAll('#modal-root > .modal-backdrop').length === 2`);
      assert.match(await js(`${top('.modal-body')}.textContent`), /Banner-Makro von 1 Session/);
      await click('Löschen');
      await wait(`!S.sessions.find(s => s.name === 'Switch').bannerMacroId`);
      await js(`${top('.x')}.click()`);

      // 8) Umwandlung aus 1.9.16: Banner-Abfrage der Session + Auto-Antwort + gemerkte Vorgabe → Makros
      await js(`(async () => {
        S.sessions.push({ id: 'old1', type: 'ssh', host: 'pa-old', name: 'Alt', banner: { prompt: ${JSON.stringify(PA)}, answer: 'yes', enter: true } });
        S.sessions.push({ id: 'old2', type: 'telnet', host: 'sw-old', name: 'Alt2', banner: { prompt: 'Continue? (y/n)', answer: 'y', enter: false } });
        await api.saveSessions(S.sessions);
        await saveSettings({ triggers: [{ id: 't1', sessionId: 'old1', banner: true, loose: true, name: 'Banner: Alt', pattern: ${JSON.stringify(PA)}, response: 'yes', enter: true, enabled: true },
          { id: 't2', name: 'More', pattern: '--More--', response: ' ', enter: false, enabled: true }],
          bannerPresets: [{ prompt: 'Accept policy [Y/N]', answer: 'Y' }] });
        await migrateBanners();
      })()`);
      const old1 = await js(`S.sessions.find(s => s.id === 'old1')`);
      const old2 = await js(`S.sessions.find(s => s.id === 'old2')`);
      assert.equal(old1.banner, undefined); assert.equal(old1.bannerMacroId, pa.bannerMacroId, 'Palo Alto → vorhandenes Vorgabe-Makro');
      const m2 = await js(`S.settings.macros.find(m => m.id === ${JSON.stringify(old2.bannerMacroId)})`);
      assert.equal(m2.name, 'Banner: Alt2'); assert.equal(m2.steps[1].text, 'y'); assert.equal(m2.steps[1].enter, false);
      assert.ok(await js(`S.settings.macros.some(m => m.banner && m.steps[0].pattern === 'Accept policy [Y/N]' && m.steps[1].text === 'Y')`));
      assert.deepEqual((await js(`S.settings.triggers`)).map(t => t.id), ['t2']);
      assert.deepEqual(await js(`S.settings.bannerPresets`), []);
      const disk = await js(`api.getSessions()`);
      assert.equal(disk.find(s => s.id === 'old2').banner, undefined);
      assert.equal(disk.find(s => s.id === 'old2').bannerMacroId, old2.bannerMacroId);
      console.log('PASS banner: Palo Alto preset as macro, runs on connect before after-connect macro, recorded on first connect, editable in session editor, manual presets, delete, 1.9.16 migration');
      server.close();
      app.exit(0);
    } catch (e) {
      console.error(e);
      await shot('banner-fail');
      server.close();
      app.exit(1);
    }
  });
});
require('../src/main');
