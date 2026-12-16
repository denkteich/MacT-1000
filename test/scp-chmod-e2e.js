'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { app, ipcMain } = require('electron');
const ownership = process.env.MACT_TEST_CHOWN === '1';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mact-scp-chmod-'));
app.setPath('userData', dir);
process.env.MACT_UPDATE_DELAY = '600000';
const pty = require.resolve('node-pty');
const noop = () => {};
require.cache[pty] = { id: pty, filename: pty, loaded: true,
  exports: { spawn: () => ({ onData: noop, onExit: noop, resize: noop, write: noop, kill: noop }) } };

const calls = [];
let refreshed = 0;
const cwd = '/test dir', name = "a file's mode.txt", host = 'test.invalid';
let entries = [
  { name, type: 'file', date: '', perms: '-rw-r--r--', owner: 'operator', group: 'staff' },
  { name: 'folder', type: 'dir', date: '', perms: 'drwxr-xr-x' }
];
app.on('browser-window-created', (_event, win) => {
  win.webContents.once('did-finish-load', async () => {
    let status = 1;
    try {
      ipcMain.removeHandler('fx:op');
      ipcMain.handle('fx:op', (_e, cfg, op, args) => {
        calls.push({ host: cfg.host, session: cfg._sessionId, op, args });
        entries = [{ ...entries[0], ...(ownership ? { group: args[2] } : { perms: '-rwxr-x---' }) }, entries[1]];
        return true;
      });
      ipcMain.removeHandler('fx:list');
      ipcMain.handle('fx:list', () => { refreshed++; return { cwd, entries }; });
      const js = code => win.webContents.executeJavaScript(code);
      async function until(fn, label) {
        const deadline = Date.now() + 5000;
        do {
          if (await fn()) return;
          await new Promise(resolve => setTimeout(resolve, 40));
        } while (Date.now() < deadline);
        throw new Error(label);
      }
      await until(() => js(`typeof S !== 'undefined' && S.tabs.length > 0`), 'app loaded');
      await js(`(() => {
        const p = {id:'chmod-test',sessionId:'s-chmod-test',cfg:{type:'ssh',host:${JSON.stringify(host)}},fx:{}};
        S.panes.set(p.id,p);
        Object.assign(FX,{pane:p,cwd:${JSON.stringify(cwd)},entries:${JSON.stringify(entries)}});
        $('#side-files').hidden = false; renderFiles();
      })()`);
      const rightClick = type => js(`$('.fx-row.${type}').dispatchEvent(new MouseEvent('contextmenu', {bubbles:true,cancelable:true})); 0`);
      const english = process.env.MACT_LANG === 'en';
      const label = ownership
        ? (english ? 'Change owner and group…' : 'Eigentümer und Gruppe ändern…')
        : (english ? 'Change permissions (chmod)…' : 'Berechtigungen ändern (chmod)…');
      const option = `[...$$('#ctx-menu .item')].find(el => el.textContent === ${JSON.stringify(label)})`;
      await rightClick('dir');
      assert.equal(await js(`!!(${option})`), false);
      await rightClick('file');
      await until(() => js(`!!(${option})`), 'localized menu');
      const open = () => js(`(${option}).click(); 0`);
      const input = ownership ? `$('input[name=chown-group]')` : `$('input[name=chmod-mode]')`;
      const typeMode = value => js(`${input}.value = ${JSON.stringify(value)}; ${input}.dispatchEvent(new Event('input',{bubbles:true})); 0`);
      const selected = () => js(`[...$$('.fx-mode-group input:checked')].map(el => el.name.replace('chmod-', ''))`);
      const toggle = name => js(`$('input[name=chmod-${name}]').click(); 0`);
      const apply = () => js(`$('.modal-foot .primary').click(); 0`);
      await open();
      assert.equal(await js(`${input}.value`), ownership ? '' : '0644');
      if (ownership) {
        assert.equal(await js(`${input}.placeholder`), 'staff');
        assert.equal(await js(`$('input[name=chown-owner]').placeholder`), 'operator');
      } else {
        await until(() => js(`$('.fx-mode-group legend').textContent === ${JSON.stringify(english ? 'Owner' : 'Eigentümer')}`), 'localized permission groups');
        assert.equal(await js(`$$('.fx-mode-group input[type=checkbox]').length`), 12);
        assert.deepEqual(await selected(), ['owner-read','owner-write','group-read','other-read']);
        await toggle('group-write');
        assert.equal(await js(`${input}.value`), '0664');
        await typeMode('751');
        assert.deepEqual(await selected(), ['owner-read','owner-write','owner-execute','group-read','group-execute','other-execute']);
        await typeMode('7751');
        assert.deepEqual((await selected()).slice(-3), ['special-setuid','special-setgid','special-sticky']);
        await toggle('owner-execute');
        assert.equal(await js(`${input}.value`), '7651');
        await toggle('special-setgid');
        assert.equal(await js(`${input}.value`), '5651');
        await typeMode('000');
        assert.deepEqual(await selected(), []);
        await typeMode('888');
        assert.deepEqual(await selected(), []);
        assert.equal(await js(`${input}.getAttribute('aria-invalid')`), 'true');
        await toggle('owner-read');
        assert.equal(await js(`${input}.value`), '0400');
        assert.equal(await js(`${input}.getAttribute('aria-invalid')`), 'false');
        assert.equal(calls.length, 0);
      }
      await js(`${input}.value = ${JSON.stringify(ownership ? 'bad:group' : '888')}`);
      await apply();
      await until(() => js(`!!$('.modal-body [role=alert]').textContent`), 'invalid mode message');
      assert.equal(calls.length, 0);
      await js(`$('.modal-head .x').click(); 0`);
      assert.equal(calls.length, 0);
      await rightClick('file');
      await open();
      if (ownership) await js(`${input}.value = 'operators'`);
      else {
        await typeMode('0640');
        await toggle('owner-execute');
        await toggle('group-execute');
        assert.equal(await js(`${input}.value`), '0750');
      }
      await apply();
      await until(() => refreshed > 0, 'file list refreshed');
      const expected = ownership ? { op: 'chown', args: [cwd + '/' + name, '', 'operators'] } : { op: 'chmod', args: [cwd + '/' + name, '0750'] };
      assert.deepEqual(calls, [{ host, session: 's-chmod-test', ...expected }]);
      await until(() => js(`$('.fx-row.file')?.title.includes(${JSON.stringify(ownership ? 'operator:operators' : '-rwxr-x---')})`), 'updated file metadata shown');
      console.log(`PASS ${expected.op} picker: menu, current values, validation, cancel, exact remote target, refresh`);
      status = 0;
    } catch (e) { console.error(e); }
    finally { fs.rmSync(dir, { recursive: true, force: true }); app.exit(status); }
  });
});
require('../src/main');
