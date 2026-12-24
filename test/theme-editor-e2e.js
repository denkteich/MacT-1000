'use strict';
/* E2E: Editor für eigene Farbschemas (ab 1.9.23)
 * Anlegen, Farben ändern, speichern und verwenden, ungültige Eingaben, Verwerfen, Löschen, Auswahl in den Einstellungen,
 * Änderungen anderer Rechner, Import und Netzwerk-Konfiguration
 * Aufruf: electron test/theme-editor-e2e.js   (MACT_SHOTS=Ordner für Bildschirmfotos) */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { app, dialog, Menu } = require('electron');
const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'mact-theme-e2e-'));
app.setPath('userData', ud);
process.env.MACT_UPDATE_DELAY = '600000';
const shots = process.env.MACT_SHOTS || '';
const EN = process.env.MACT_THEME_EN === '1'; // nur für Bildschirmfotos auf Englisch
fs.writeFileSync(path.join(ud, 'settings.json'), JSON.stringify({ language: EN ? 'en' : 'de' }));
const noop = () => {};
const pty = require.resolve('node-pty');
require.cache[pty] = { id: pty, filename: pty, loaded: true, exports: { spawn: () => ({ onData: noop, onExit: noop, resize: noop, write: noop, kill: noop }) } };

app.on('browser-window-created', (_event, win) => {
  win.webContents.once('did-finish-load', async () => {
    const js = code => win.webContents.executeJavaScript(code);
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    const wait = async (code) => { for (let i = 0; i < 100; i++) { if (await js(`!!(${code})`)) return; await sleep(75); } throw new Error('timeout: ' + code); };
    const shot = async (name) => { if (!shots) return; await sleep(300); fs.writeFileSync(path.join(shots, name + '.png'), (await win.webContents.capturePage()).toPNG()); };
    const top = '#modal-root > .modal-backdrop:last-child';
    const btn = (label) => js(`(() => { const b = [...document.querySelectorAll('${top} .btn')].find(b => b.textContent === ${JSON.stringify(label)}); if (!b) throw new Error('Knopf fehlt: ' + ${JSON.stringify(label)}); b.click(); })()`);
    const set = (name, v, ev = 'input') => js(`(() => { const i = document.querySelector('${top} [name=${name}]'); i.value = ${JSON.stringify(v)}; i.dispatchEvent(new Event('${ev}', { bubbles: true })); })()`);
    const pickTheme = (id) => js(`document.querySelector('.theme-item[data-theme-id="${id}"]').click()`);
    const esc = () => js(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
    const stored = async () => (await js('api.getSettings()'));
    const open = async () => { await js(`runCommand('themes')`); await wait(`document.querySelector('.theme-editor')`); };
    const closed = `!document.querySelector('.modal')`;
    try {
      await wait(`typeof S !== 'undefined' && S.tabs.length > 0`);
      if (EN) {
        await open(); await btn('New scheme'); await shot('theme-en');
        assert.equal(await js(`document.querySelector('[name=themeName]').value`), 'MacT-1000 Dark (Copy)');
        assert.doesNotMatch(await js(`document.querySelector('.modal').innerText + [...document.querySelectorAll('.theme-colors [aria-label]')].map(e => e.getAttribute('aria-label')).join(' ')`), /[äöüß]|Farb|Eigene|Schrift|Hinter|hell|Oberfl|Speichern/);
        app.exit(0); return;
      }
      assert.ok(Menu.getApplicationMenu().items.some(m => m.submenu && m.submenu.items.some(i => i.label === 'Farbschemas…')), 'Menüpunkt');

      // 1) eingebautes Schema: nur ansehen
      await open();
      assert.equal(await js(`document.querySelector('[name=c_red]').disabled && document.querySelector('[name=themeName]').disabled`), true);
      await shot('theme-1-builtin');
      // 2) neues Schema: Kopie, ändern, speichern und verwenden
      await btn('Neues Schema');
      assert.equal(await js(`document.querySelector('[name=themeName]').value`), 'MacT-1000 Dunkel (Kopie)');
      await set('themeName', 'Hell'); // eigener Name, der wie ein übersetzbarer Text aussieht
      await set('c_background', 'FFE');
      await set('c_foreground', '#ffffdd');
      assert.match(await js(`document.querySelector('.theme-note').textContent`), /schwer lesbar/);
      await set('c_foreground', '#102030');
      assert.equal(await js(`document.querySelector('.theme-note').textContent`), '');
      assert.equal(await js(`getComputedStyle(document.querySelector('.theme-preview')).backgroundColor`), 'rgb(255, 255, 238)');
      await js(`(() => { const p = document.querySelector('[name=c_red]').previousElementSibling; p.value = '#aa0000'; p.dispatchEvent(new Event('input')); })()`);
      assert.equal(await js(`document.querySelector('[name=c_red]').value`), '#aa0000');
      await set('c_green', '#12');
      await btn('Speichern und verwenden');
      assert.match(await js(`document.querySelector('.theme-err').textContent`), /Hexwert/);
      assert.equal((await stored()).customThemes, undefined, 'ungültige Farbe wird nicht gespeichert');
      await set('c_green', '#006600');
      await shot('theme-2-edit');
      await btn('Speichern und verwenden');
      await wait(closed);
      let st = await stored();
      const id = st.theme;
      assert.match(id, /^custom-/);
      assert.equal(st.customThemes.length, 1);
      assert.deepEqual([st.customThemes[0].name, st.customThemes[0].background, st.customThemes[0].green], ['Hell', '#ffffee', '#006600']);
      assert.equal(await js(`document.body.dataset.theme`), 'light', 'helle Oberfläche nach Hintergrund');
      assert.equal(await js(`[...S.panes.values()][0].term.options.theme.background`), '#ffffee');
      assert.equal(await js(`[...S.panes.values()][0].el.style.getPropertyValue('--tbg')`), '#ffffee');
      await shot('theme-3-used');

      // 3) Änderung am verwendeten Schema wirkt sofort; Oberfläche dunkel erzwingen
      await open();
      assert.equal(await js(`document.querySelector('.theme-item.selected').dataset.themeId`), id);
      await set('c_background', '#ddeeff'); await set('themeUi', 'dark', 'change');
      await btn('Speichern'); await wait(closed);
      assert.equal(await js(`[...S.panes.values()][0].term.options.theme.background`), '#ddeeff');
      assert.equal(await js(`document.body.dataset.theme`), 'dark');

      // 4) Esc mit Änderungen fragt nach; Verwerfen lässt alles beim Alten
      await open();
      await set('c_background', '#000000');
      await esc(); await wait(`document.querySelectorAll('.modal').length === 2`);
      await btn('Abbrechen'); await wait(`document.querySelectorAll('.modal').length === 1`);
      assert.equal(await js(`document.querySelector('[name=c_background]').value`), '#000000');
      await btn('Abbrechen'); await wait(`document.querySelectorAll('.modal').length === 2`);
      await btn('Verwerfen'); await wait(closed);
      assert.equal((await stored()).customThemes[0].background, '#ddeeff');
      await open(); await esc(); await wait(closed); // ohne Änderungen keine Rückfrage

      // 5) aus den Einstellungen: Auswahl wird aktualisiert, übrige Eingaben bleiben
      await js(`runCommand('settings')`); await wait(`document.querySelector('.modal select[name=theme]')`);
      await set('fontSize', '15');
      await btn('Farbschemas bearbeiten…'); await wait(`document.querySelector('.theme-editor')`);
      await pickTheme('solarized'); await btn('Neues Schema'); await set('themeName', 'Nacht'); await set('c_background', '#10141f'); await set('c_cursor', '#ffb454'); await shot('theme-5-nacht');
      await btn('Speichern und verwenden'); await wait(`!document.querySelector('.theme-editor')`);
      const id2 = (await stored()).theme;
      assert.equal(await js(`document.querySelector('select[name=theme]').value`), id2);
      assert.deepEqual(await js(`[...document.querySelector('select[name=theme]').options].slice(5).map(o => o.textContent)`), ['Hell', 'Nacht']);
      await shot('theme-4-settings');
      await btn('Speichern'); await wait(closed); await wait('S.settings.fontSize === 15');
      assert.equal((await stored()).theme, id2);

      // 6) anderer Rechner ergänzt ein Schema, während der Editor offen ist → bleibt erhalten
      await open();
      await js(`S.settings = { ...S.settings, customThemes: [...S.settings.customThemes, { ...THEMES.classic, id: 'custom-fremd', name: 'Fremd' }] }`);
      await btn('Löschen'); // „Nacht“, gerade verwendet
      await btn('Speichern'); await wait(closed);
      st = await stored();
      assert.deepEqual(st.customThemes.map(t => t.name), ['Hell', 'Fremd']);
      assert.equal(st.theme, 'standard', 'gelöschtes Schema wird nicht mehr verwendet');

      // 7) Import mit „Zusammenführen“ behält eigene Schemas
      const file = path.join(ud, 'import.json');
      const { buildExport } = require('../src/config-io');
      fs.writeFileSync(file, JSON.stringify(buildExport({ sessions: [], settings: { theme: 'custom-imp', customThemes: [{ ...st.customThemes[0], name: 'Hell neu' }, { id: 'custom-imp', name: 'Importiert', background: '#101010' }] } })));
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] });
      await js(`api.pickImport().then(() => api.applyImport({ mode: 'merge', sessions: false, ui: false }))`);
      st = await stored();
      assert.deepEqual(st.customThemes.map(t => t.name), ['Hell neu', 'Fremd', 'Importiert']);
      assert.equal(st.theme, 'custom-imp');

      // 8) Netzwerk-Konfiguration: allgemeine Einstellungen nachträglich teilen führt Schemas zusammen
      const net = path.join(ud, 'net'); fs.mkdirSync(net);
      const cfgFile = path.join(net, 'MacT-1000-config.json');
      const share = (all) => js(`api.shared.enable({ dir: ${JSON.stringify(net)}, mode: 'merge', allSettings: ${all} })`);
      await share(true);
      assert.equal(JSON.parse(fs.readFileSync(cfgFile, 'utf8')).settings.customThemes.length, 3);
      await js(`api.shared.update({ allSettings: false })`);
      await js(`api.getSettings().then(s => { S.settings = s; return saveSettings({ customThemes: [{ ...THEMES.light, id: 'custom-lokal', name: 'Lokal' }] }); })`);
      await js(`api.shared.update({ allSettings: true })`);
      assert.deepEqual((await stored()).customThemes.map(t => t.name).sort(), ['Fremd', 'Hell neu', 'Importiert', 'Lokal']);
      console.log('theme-editor-e2e: OK');
      app.exit(0);
    } catch (e) { console.error(e); await shot('theme-fehler'); app.exit(1); }
  });
});
require('../src/main.js');
