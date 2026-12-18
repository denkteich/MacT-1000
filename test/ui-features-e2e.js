'use strict';
/* E2E: Seitenleiste/obere Leiste per Knopf, Theme „Hellmut Bier“, serielle Profile, sudo-Option, Marvin-Mode-Einstellung, neue Server */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { app } = require('electron');
const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'mact-ui-features-'));
app.setPath('userData', ud);
process.env.MACT_UPDATE_DELAY = '600000';
const shots = process.env.MACT_SHOTS || '';
const noop = () => {};
const pty = require.resolve('node-pty');
require.cache[pty] = { id: pty, filename: pty, loaded: true, exports: { spawn: () => ({ onData: noop, onExit: noop, resize: noop, write: noop, kill: noop }) } };

app.on('browser-window-created', (_event, win) => {
  win.webContents.once('did-finish-load', async () => {
    const js = code => win.webContents.executeJavaScript(code);
    const wait = async code => { for (let i = 0; i < 80; i++) { if (await js(`!!(${code})`)) return; await new Promise(r => setTimeout(r, 75)); } throw new Error('timeout: ' + code); };
    const shot = async (name) => { if (!shots) return; await new Promise(r => setTimeout(r, 250)); const img = await win.webContents.capturePage(); fs.writeFileSync(path.join(shots, name + '.png'), img.toPNG()); };
    const click = sel => js(`document.querySelector(${JSON.stringify(sel)}).click()`);
    const visible = sel => js(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); return !!e && e.offsetParent !== null && getComputedStyle(e).display !== 'none'; })()`);
    const settings = () => js(`api.getSettings()`);
    try {
      await wait(`typeof S !== 'undefined' && S.tabs.length > 0`);
      await shot('01-start');
      // Seitenleiste per Knopf in der Tab-Leiste
      assert.equal(await visible('#sidebar'), true);
      await click('#side-toggle');
      await wait(`document.querySelector('#sidebar').hidden`);
      assert.equal((await settings()).sidebarVisible, false);
      await shot('02-sidebar-hidden');
      await click('#side-toggle');
      await wait(`!document.querySelector('#sidebar').hidden`);
      // Obere Leiste per Knopf aus, kleiner Knopf oben links wieder ein
      await click('#btn-topbar-hide');
      await wait(`document.body.classList.contains('topbar-hidden')`);
      assert.equal(await visible('#topbar'), false);
      assert.equal(await visible('#topbar-show'), true);
      const r = await js(`(() => { const b = document.querySelector('#topbar-show').getBoundingClientRect(); return { x: b.left, y: b.top, w: b.width }; })()`);
      assert.ok(r.x < 120 && r.y < 20 && r.w <= 24, 'kleiner Knopf oben links: ' + JSON.stringify(r));
      assert.equal((await settings()).topbarVisible, false);
      await shot('03-topbar-hidden');
      await click('#side-toggle');
      await wait(`document.querySelector('#sidebar').hidden`);
      await shot('04-both-hidden');
      await click('#side-toggle');
      await click('#topbar-show');
      await wait(`!document.body.classList.contains('topbar-hidden')`);
      assert.equal(await visible('#topbar'), true);
      // Theme „Hellmut Bier“ = Kopie von „Hell“
      assert.equal(await js(`THEMES.hellmut.name`), 'Hellmut Bier');
      assert.equal(await js(`JSON.stringify({ ...THEMES.hellmut, name: '' }) === JSON.stringify({ ...THEMES.light, name: '' })`), true);
      await js(`saveSettings({ theme: 'hellmut' })`);
      await wait(`document.body.dataset.theme === 'light'`);
      await shot('05-hellmut-bier');
      // Einstellungen: Marvin Mode
      await js(`runCommand('settings')`);
      await wait(`document.querySelector('.modal select[name=rdpMode]')`);
      assert.match(await js(`document.querySelector('.modal select[name=rdpMode]').closest('label').textContent`), /RDP-Verbindung \(Marvin Mode\)/);
      assert.ok((await js(`[...document.querySelector('.modal select[name=theme]').options].map(o => o.textContent).join('|')`)).includes('Hellmut Bier'));
      await shot('06-settings');
      await js(`document.querySelector('.modal select[name=rdpMode]').value = 'internal'; document.querySelector('.modal-foot .primary').click()`);
      await wait(`S.settings.rdpMode === 'internal'`);
      await js(`saveSettings({ theme: 'standard' })`);
      // Serielle Profile
      await js(`sessionDialog({ cfg: { type: 'serial', path: '/dev/cu.test', baudRate: 9600 }, mode: 'new', onSubmit: () => {} })`);
      await wait(`document.querySelector('.modal select[data-serial-profile]')`);
      assert.equal(await js(`document.querySelector('.modal select[data-serial-profile]').value`), '1', '9600 8N1 erkannt');
      await js(`{ const s = document.querySelector('.modal select[data-serial-profile]'); s.value = '0'; s.dispatchEvent(new Event('change')); }`);
      assert.equal(await js(`document.querySelector('.modal [name=baudRate]').value`), '115200');
      await shot('07-serial-profile');
      await js(`{ const b = document.querySelector('.modal [name=baudRate]'); b.value = '19200'; b.dispatchEvent(new Event('input')); }`);
      assert.equal(await js(`document.querySelector('.modal select[data-serial-profile]').value`), '', 'manuelle Eingabe → Manuell');
      await js(`document.querySelector('.modal .x').click()`);
      // SSH: sudo -s
      await js(`sessionDialog({ cfg: { type: 'ssh', host: 'srv1', sudoAfterLogin: true }, mode: 'new', onSubmit: () => {} })`);
      await wait(`document.querySelector('.modal input[name=sudoAfterLogin]')`);
      assert.equal(await js(`document.querySelector('.modal input[name=sudoAfterLogin]').checked`), true);
      await js(`document.querySelector('.modal input[name=sudoAfterLogin]').scrollIntoView()`);
      await shot('08-ssh-sudo');
      await js(`document.querySelector('.modal .x').click()`);
      // Server: DHCP, Syslog, NTP
      await js(`setSideTab('servers')`);
      for (const k of ['dhcp', 'syslog', 'ntp']) assert.equal(await js(`!!document.querySelector('#srv-${k}-card')`), true, k);
      await js(`SRV.open = 'dhcp'; renderServers()`);
      await shot('09-dhcp');
      await js(`SRV.open = 'ntp'; renderServers(); document.querySelector('#srv-ntp-port').value = '11124'`);
      await js(`srvToggle('ntp')`);
      await wait(`SRV.st.ntp && SRV.st.ntp.running`);
      await shot('10-ntp-running');
      await js(`srvToggle('ntp')`);
      await wait(`!SRV.st.ntp.running`);
      // DHCP: dreimal bestätigen, Knöpfe zufällig vertauscht. Port 16767 statt 67, damit kein Gerät eine Adresse bekommt.
      await js(`SRV.open = 'dhcp'; renderServers(); document.querySelector('#srv-dhcp-port').value = '16767'; 0`);
      const order = () => js(`[...document.querySelectorAll('.modal-foot .btn')].map(b => b.textContent).join('|')`);
      const answer = (label) => js(`[...document.querySelectorAll('.modal-foot .btn')].find(b => b.textContent === ${JSON.stringify(label)}).click(); 0`);
      const orders = new Set();
      let starts = 0;
      for (let run = 0; run < 6; run++) {
        const done = js(`srvToggle('dhcp').then(() => 0)`);
        let cancelled = false;
        for (let step = 1; step <= 3; step++) {
          await wait(`document.querySelector('[data-dhcp-confirm="${step}"]')`);
          orders.add(await order());
          if (run === 0 && step === 1) await shot('11-dhcp-confirm');
          if (run === 0 && step === 2) { await answer('Abbrechen'); cancelled = true; break; }
          await answer('OK');
        }
        await done;
        if (await js(`!!(SRV.st.dhcp && SRV.st.dhcp.running)`)) { starts++; await js(`srvToggle('dhcp').then(() => 0)`); }
        assert.equal(await js(`!!(SRV.st.dhcp && SRV.st.dhcp.running)`), false);
        if (cancelled) assert.equal(starts, 0, 'Abbrechen bei Frage 2 startet nicht');
      }
      assert.equal(starts, 5, '5× dreimal OK → 5 Starts');
      assert.deepEqual([...orders].sort(), ['Abbrechen|OK', 'OK|Abbrechen'], 'beide Reihenfolgen kommen vor');
      console.log('PASS ui features: sidebar/topbar toggles, Hellmut Bier, Marvin Mode setting, serial profiles, sudo option, DHCP/Syslog/NTP cards');
      app.exit(0);
    } catch (e) { console.error(e); await shot('99-fail'); app.exit(1); }
  });
});
require('../src/main');
