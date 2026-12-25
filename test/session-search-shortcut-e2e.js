'use strict';
/* ⌥⌘F bzw. Alt+Umschalt+F: Suchfeld der Session-Liste fokussieren (MACT_TEST_PLATFORM=win32 prüft die Windows-Belegung) */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { app, Menu } = require('electron');
const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'mact-search-key-'));
fs.writeFileSync(path.join(ud, 'sessions.json'), JSON.stringify([{ id: 'one', type: 'ssh', name: 'Core router', host: 'core.example' }]));
app.setPath('userData', ud);
process.env.MACT_UPDATE_DELAY = '600000';
const noop = () => {};
const pty = require.resolve('node-pty');
require.cache[pty] = { id: pty, filename: pty, loaded: true, exports: { spawn: () => ({ onData: noop, onExit: noop, resize: noop, write: noop, kill: noop }) } };

const en = process.env.MACT_LANG === 'en';
const win32 = (process.env.MACT_TEST_PLATFORM || process.platform) === 'win32';
app.on('browser-window-created', (_event, win) => {
  win.webContents.once('did-finish-load', async () => {
    const js = code => win.webContents.executeJavaScript(code);
    const wait = async code => {
      for (let i = 0; i < 80; i++) {
        if (await js(code)) return;
        await new Promise(resolve => setTimeout(resolve, 75));
      }
      throw new Error(code);
    };
    const focused = `document.activeElement === $('#side-filter') && $('#side-filter').offsetParent !== null`;
    const focusTerminal = () => js(`activePane().term.focus(); 0`);
    try {
      await wait(`typeof S !== 'undefined' && S.tabs.length && activePane()?.term && document.querySelector('#session-tree .sess')`);

      // Menüeintrag, Kürzel und keine doppelte Belegung
      const items = [];
      const walk = menu => menu.items.forEach(i => { items.push(i); if (i.submenu) walk(i.submenu); });
      walk(Menu.getApplicationMenu());
      const item = items.find(i => i.label === (en ? 'Search Sessions…' : 'Sessions suchen…'));
      assert.ok(item, 'menu entry');
      assert.equal(item.accelerator, win32 ? 'Alt+Shift+F' : 'Cmd+Alt+F');
      assert.equal(items.filter(i => i.accelerator === item.accelerator).length, 1, 'shortcut is unique');
      assert.equal(await js(`$('#side-filter').title`), (en ? 'Search sessions' : 'Sessions suchen') + (win32 ? (en ? ' (Alt+Shift+F)' : ' (Alt+Umschalt+F)') : ' (⌥⌘F)'));

      // Das Terminal reicht das Kürzel an das Menü durch
      const combo = win32 ? { key: 'F', altKey: true, shiftKey: true } : { key: 'ƒ', altKey: true, metaKey: true };
      assert.equal(await js(`activePane().keyHandler(new KeyboardEvent('keydown', ${JSON.stringify(combo)}))`), false);

      // Seitenleiste sichtbar: Fokus aus dem Terminal ins Suchfeld, vorhandener Text wird markiert
      await js(`$('#side-filter').value = 'core'; 0`);
      await focusTerminal();
      assert.equal(await js(focused), false);
      item.click();
      await wait(focused);
      assert.deepEqual(await js(`[$('#side-filter').selectionStart, $('#side-filter').selectionEnd]`), [0, 4]);

      // Anderer Reiter
      for (const tab of ['files', 'servers']) {
        await js(`setSideTab('${tab}'); 0`);
        await focusTerminal();
        item.click();
        await wait(focused);
        assert.equal(await js(`$('.side-tab.on').dataset.tab`), 'sessions');
      }

      // Seitenleiste ausgeblendet
      await js(`setSideTab('servers'); saveSettings({ sidebarVisible: false })`);
      assert.equal(await js(`$('#sidebar').hidden`), true);
      await focusTerminal();
      item.click();
      await wait(focused);
      assert.equal(await js(`$('#sidebar').hidden`), false);
      assert.equal(await js(`S.settings.sidebarVisible`), true);

      // Offener Dialog behält den Fokus
      await js(`newSessionDialog(); 0`);
      await wait(`!!$('.modal-backdrop')`);
      await wait(`!!document.activeElement.closest('.modal')`); // der Dialog setzt den Fokus verzögert
      item.click();
      await new Promise(resolve => setTimeout(resolve, 300));
      assert.equal(await js(`!!document.activeElement.closest('.modal')`), true);

      console.log('PASS session search shortcut: menu entry, terminal pass-through, other sidebar tab, hidden sidebar and open dialog');
      app.exit(0);
    } catch (e) { console.error(e); app.exit(1); }
  });
});
require('../src/main');
