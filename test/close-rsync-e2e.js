'use strict';
// Linux integration test with a real local Bash PTY and a quiet, rate-limited rsync.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { app } = require('electron');
const pty = require('node-pty');
const spawn = pty.spawn;
const livePtys = new Set();
pty.spawn = (...args) => {
  const proc = spawn(...args);
  livePtys.add(proc);
  proc.onExit(() => livePtys.delete(proc));
  return proc;
};

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mact-close-rsync-'));
const source = path.join(dir, 'source'), destination = path.join(dir, 'destination'), started = path.join(dir, 'started');
const contents = Buffer.alloc(256 * 1024, 42);
fs.writeFileSync(source, contents);
fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ defaultShell: '/bin/bash' }));
process.env.PS1 = 'rsync-test$ ';
process.env.MACT_UPDATE_DELAY = '600000';
app.setPath('userData', dir);
execFileSync('rsync', ['--version']);

app.on('browser-window-created', (_event, win) => {
  win.webContents.once('did-finish-load', async () => {
    const js = code => win.webContents.executeJavaScript(code);
    const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
    async function until(condition, label) {
      const deadline = Date.now() + 12000;
      while (Date.now() < deadline) {
        if (await condition()) return;
        await delay(40);
      }
      throw new Error(label);
    }
    const p = `[...S.panes.values()].find(p => p.cfg?.name === 'Quiet rsync')`;
    let status = 1;
    try {
      await until(() => js(`typeof S !== 'undefined' && S.tabs.length > 0`), 'App loaded');
      const cmd = `touch '${started}'; rsync --bwlimit=64 '${source}' '${destination}'`;
      const args = ['--local', '--title', 'Quiet rsync', '--run', cmd, '--close', '0.8'];
      await js(`api.ext.simulate('cli', ${JSON.stringify(args)})`);
      await until(() => js(`!!document.querySelector('.modal-foot .primary')`), 'Confirm external run');
      await js(`document.querySelector('.modal-foot .primary').click(); 0`);
      await until(() => fs.existsSync(started), 'rsync invoked');
      await delay(1250);
      assert.equal(fs.existsSync(destination), false, 'Still copying after longer than the requested timeout');
      assert.equal(await js(`${p}?.state === 'running' && ${p}.autoCloseBar.hidden`), true);
      await until(() => js(`${p} && !${p}.autoCloseBar.hidden`), 'Countdown shown after prompt returns');
      assert.deepEqual(fs.readFileSync(destination), contents);
      await until(() => js(`!${p}`), 'Pane closed after countdown');
      console.log('PASS real Bash PTY: quiet rsync outlasts --close and finishes before pane closes');
      status = 0;
    } catch (e) { console.error(e); }
    try {
      for (const proc of livePtys) proc.kill();
      await until(() => livePtys.size === 0, 'PTY processes exited before Electron shuts down');
    } catch (e) { console.error(e); status = 1; }
    fs.rmSync(dir, { recursive: true, force: true });
    app.exit(status);
  });
});
require('../src/main.js');
