'use strict';
// Electron under Linux: real local PTYs, isolated app folders, mocked native folder picker.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { app, dialog } = require('electron');
const pty = require('node-pty');
const realSpawn = pty.spawn;
const live = new Set();
pty.spawn = (...args) => {
  const proc = realSpawn(...args);
  live.add(proc);
  proc.onExit(() => live.delete(proc));
  return proc;
};

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mact-pane-log-e2e-'));
const desktop = path.join(dir, 'Desktop'), custom = path.join(dir, 'Custom'), defaultDir = path.join(dir, 'logs');
const windowsUi = process.env.MACT_TEST_PLATFORM === 'win32';
for (const d of [desktop, custom]) fs.mkdirSync(d);
app.setPath('userData', dir);
app.setPath('desktop', desktop);
fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ defaultShell: '/bin/bash', closeLocalOnExit: false }));
process.env.MACT_UPDATE_DELAY = '600000';
let picked = 0;
dialog.showOpenDialog = async (window, opts) => {
  assert.ok(window);
  assert.ok(opts.properties.includes('openDirectory'));
  picked++;
  return picked === 1 ? { canceled: true, filePaths: [] } : { canceled: false, filePaths: [custom] };
};

app.on('browser-window-created', (_e, win) => {
  win.webContents.once('did-finish-load', async () => {
    const js = (code) => win.webContents.executeJavaScript(code);
    async function until(fn, label) {
      const deadline = Date.now() + 8000;
      while (Date.now() < deadline) {
        if (await fn()) return;
        await new Promise(resolve => setTimeout(resolve, 35));
      }
      throw new Error(label);
    }
    const p = i => `[...S.panes.values()][${i}]`;
    const filename = '$("input[name=logFilename]")', folder = '$("input[name=logFolder]")';
    const read = f => fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : '';
    const val = (target, value) => js(`${target}.value = ${JSON.stringify(value)}`);
    const start = () => js(`$('.modal-foot .primary').click(); 0`);
    const enter = (i, command) => js(`${p(i)}.sendRaw(${JSON.stringify(command + '\r')}); 0`);
    const open = async i => {
      await js(`${p(i)}.logBtn.click(); 0`);
      await until(() => js(`!!${filename}`), 'Log dialog open');
    };
    const recording = i => js(`${p(i)}.logBtn.getAttribute('aria-pressed') === 'true'`);
    const esc = () => js(`${filename}.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); 0`);
    let status = 1;
    try {
      await until(() => js(`typeof S !== 'undefined' && ${p(0)}?.state === 'running'`), 'First shell ready');
      await js(`splitPane(${p(0)}, 'row', { type:'local', loginShell:false }); 0`);
      await until(() => js(`${p(1)}?.state === 'running'`), 'Second shell ready');
      await open(0);
      assert.equal(await js(`${folder}.value`), defaultDir);
      assert.equal(await js(`$('.modal-head span').textContent`), process.env.MACT_LANG === 'en' ? 'Save pane log' : 'Pane-Protokoll speichern');
      if (!windowsUi) {
        await js(`runCommand('splitV'); 0`); // native Mac menu invokes this command for Cmd+D
        assert.equal(await js(`${folder}.value`), desktop);
        assert.equal(await js(`S.panes.size`), 2);
      }
      await esc();
      await until(() => js(`!${filename} && !${p(0)}.logDialog`), 'Escape closes modal');
      assert.equal(fs.existsSync(defaultDir), false);

      await open(0);
      await val(filename, 'one');
      await start();
      await until(() => recording(0), 'First shell recording');
      const first = path.join(defaultDir, 'one.log'), second = path.join(desktop, 'keep.log');
      assert.equal(await recording(1), false);
      await open(1);
      await val(filename, 'keep');
      await js(`${filename}.dispatchEvent(new KeyboardEvent('keydown', { key:'d', ${windowsUi ? 'ctrlKey' : 'metaKey'}:true, bubbles:true, cancelable:true })); 0`);
      assert.equal(await js(`${folder}.value`), desktop);
      assert.equal(await js(`${filename}.value`), 'keep', 'Desktop shortcut preserves file name');
      fs.writeFileSync(second, 'original');
      await start();
      await until(() => js(`!$('.pane-log-error').hidden`), 'Existing file reported');
      assert.equal(read(second), 'original');
      fs.unlinkSync(second);
      await start();
      await until(() => recording(1), 'Second shell recording on Desktop');
      await enter(0, "printf '\\033[31m%s\\033[0m\\n' 'only-first'");
      await enter(1, "printf '%s\\n' 'only-second'");
      await until(() => read(first).includes('\nonly-first\n') && read(second).includes('\nonly-second\n'), 'Separate output files');
      assert.doesNotMatch(read(first), /only-second|\x1b/);
      assert.doesNotMatch(read(second), /only-first|\x1b/);
      await js(`${p(0)}.logBtn.click(); 0`);
      assert.equal(await recording(0), false);
      assert.equal(await recording(1), true);
      await enter(0, "printf 'not-logged\\n'");
      await enter(1, "printf '\\nexit-marker\\n'; exit");
      await until(() => js(`${p(1)}.state === 'exited'`), 'Shell exits');
      assert.match(read(second), /\nexit-marker\n/);
      assert.doesNotMatch(read(first), /not-logged/);
      assert.equal(await recording(1), false);

      await open(0);
      const browse = () => js(`$('.pane-log-locations button').click(); 0`);
      await browse();
      await until(() => js(`!$('.pane-log-locations button').disabled`), 'Native folder picker cancels');
      assert.equal(await js(`${folder}.value`), defaultDir);
      await browse();
      await until(() => js(`${folder}.value === ${JSON.stringify(custom)}`), 'Native folder selection populated');
      await val(filename, 'custom.log');
      await start();
      await until(() => recording(0), 'Custom folder recording');
      assert.ok(fs.existsSync(path.join(custom, 'custom.log')));
      await js(`closePane(${p(0)}); 0`);
      if (!windowsUi) {
        const n = await js(`S.panes.size`);
        await js(`runCommand('splitV'); 0`);
        assert.equal(await js(`S.panes.size`), n + 1, 'Mac Cmd+D still splits a pane outside the log dialog');
      }
      console.log(`PASS pane logging: default, Cancel, ${windowsUi ? 'Ctrl+D' : 'Cmd+D'}, no overwrite, independent panes, stop/exit, native folder selection`);
      status = 0;
    } catch (e) { console.error(e); }
    try {
      for (const proc of live) proc.kill();
      await until(() => live.size === 0, 'PTY processes exited before Electron shuts down');
    } catch (e) { console.error(e); status = 1; }
    fs.rmSync(dir, { recursive: true, force: true });
    app.exit(status);
  });
});
require('../src/main');
