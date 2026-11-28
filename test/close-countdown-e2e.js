'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { app } = require('electron');
const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'mact-close-countdown-'));
const log = path.join(ud, 'output.log');
app.setPath('userData', ud);
process.env.MACT_UPDATE_DELAY = '600000';
const ptys = [];
const noop = () => {};
const pty = require.resolve('node-pty');
require.cache[pty] = { id: pty, filename: pty, loaded: true, exports: { spawn: () => {
  const p = { onData: fn => { p.data = fn; }, onExit: fn => { p.exit = fn; }, resize: noop, sent: [],
    write(d) { this.sent.push(d); }, kill: () => { p.killed = true; } };
  ptys.push(p);
  return p;
} } };
let verified = false;
app.on('before-quit', e => { if (!verified) { e.preventDefault(); console.error('Unexpected automatic quit'); app.exit(1); } });

app.on('browser-window-created', (_event, win) => {
  win.webContents.once('did-finish-load', async () => {
    const js = code => win.webContents.executeJavaScript(code);
    async function wait(predicate, label = String(predicate)) {
      for (let i = 0; i < 160; i++) {
        if (await predicate()) return;
        await new Promise(resolve => setTimeout(resolve, 45));
      }
      throw new Error(label);
    }
    const until = code => wait(() => js(code), code);
    const pane = name => `[...S.panes.values()].find(p => p.cfg?.name === ${JSON.stringify(name)})`;
    const sim = args => js(`api.ext.simulate('cli', ${JSON.stringify(args)})`);
    const keep = pane('Keep'), close = pane('Close'), restart = pane('Restart'), quiet = pane('Quiet'), custom = pane('Custom');
    const en = process.env.MACT_LANG === 'en';
    const keepLabel = en ? 'Keep open' : 'Offen lassen';
    const blocked = en ? 'MacT-1000 stays open because automatic closing was canceled for a pane.' : 'MacT-1000 bleibt geöffnet: Für ein Pane wurde das automatische Schließen abgebrochen.';
    const timeout = setTimeout(() => { console.error('Test timeout'); app.exit(1); }, 25000);
    try {
      await until(`typeof S !== 'undefined' && S.tabs.length > 0`);
      const initial = ptys.length;
      await sim(['--local', '--title', 'Keep', '--close', '4', '--log', log,
        '--local', '--title', 'Close', '--close', '4', '--tile', '--quit']);
      await until(`!!document.querySelector('.modal-foot .primary')`);
      await js(`document.querySelector('.modal-foot .primary').click(); 0`);
      await until(`${keep}?.state === 'running' && ${close}?.state === 'running'`);
      assert.equal(await js(`${keep}.autoCloseBar.hidden && ${close}.autoCloseBar.hidden`), true);
      const [keptPty, closingPty] = ptys.slice(initial);
      keptPty.data('ready$ ');
      closingPty.data('ready$ ');
      await until(`!${keep}.autoCloseBar.hidden && !${close}.autoCloseBar.hidden`);
      assert.match(await js(`${keep}.autoCloseTime.textContent`), /^[1-4] s$/);
      assert.equal(await js(`${keep}.autoCloseBar.querySelector('button').textContent`), keepLabel);
      await until(`${keep}.autoCloseTime.textContent === '3 s'`);
      const [oldDeadline, otherDeadline] = await js(`[${keep}._autoClose.deadline, ${close}._autoClose.deadline]`);
      keptPty.data('\r\nnew line\r\nready$ ');
      await until(`${keep}._autoClose.deadline > ${oldDeadline} && ${keep}.autoCloseTime.textContent === '4 s'`);
      assert.equal(await js(`${close}._autoClose.deadline`), otherDeadline);
      await js(`${keep}.autoCloseBar.querySelector('button').click(); 0`);
      assert.equal(await js(`${keep}.autoCloseBar.hidden && ${keep}._autoClose === null && ${keep}.state === 'running'`), true);
      assert.equal(keptPty.killed, undefined);
      keptPty.data('still logging after cancellation\r\n');
      await wait(() => fs.existsSync(log) && fs.readFileSync(log, 'utf8').includes('still logging after cancellation'), 'Log stays active');
      keptPty.exit({ exitCode: 0 });
      await until(`${keep}?.state === 'exited'`);
      await until(`!${close}`);
      assert.equal(closingPty.killed, true);
      await until(`document.querySelector('#toast').textContent === ${JSON.stringify(blocked)}`);
      assert.equal(await js(`${keep}.autoCloseBar.hidden && ${keep}.state === 'exited'`), true);

      await sim(['--local', '--title', 'Restart', '--close', '0.9']);
      await until(`${restart}?.state === 'running'`);
      ptys.at(-1).data('ready$ ');
      await until(`!${restart}.autoCloseBar.hidden`);
      assert.match(await js(`${restart}.autoCloseTime.textContent`), en ? /^0\.[1-9] s$/ : /^0,[1-9] s$/);
      await js(`${restart}.restart(); 0`);
      await until(`${restart}?.state === 'running' && ${restart}.autoCloseBar.hidden`);
      // Wait past the original deadline to ensure it cannot close this new connection.
      await new Promise(resolve => setTimeout(resolve, 1050));
      assert.equal(await js(`${restart}?.state`), 'running');

      const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
      const stillWaiting = async (p, stub) => {
        await delay(650); // Länger als der angeforderte Countdown.
        assert.equal(await js(`${p}?.state === 'running' && ${p}.autoCloseBar.hidden && !${p}._autoClose`), true);
        assert.equal(stub.killed, undefined);
      };
      await sim(['--local', '--title', 'Quiet', '--run', 'rsync source destination', '--close', '0.4']);
      await until(`!!document.querySelector('.modal-foot .primary')`);
      await js(`document.querySelector('.modal-foot .primary').click(); 0`);
      await until(`${quiet}?.state === 'running'`);
      const quietPty = ptys.at(-1);
      quietPty.data('\x1b[32mhost:~$\x1b[0m ');
      await wait(() => quietPty.sent.includes('rsync source destination\r'), 'Command was sent');
      await until(`${quiet}.macroRun?.step?.t === 'close'`);
      await stillWaiting(quiet, quietPty); // alter Prompt steht noch auf dem Bildschirm
      quietPty.data('\x1b[?25h'); // kein neuer Prompt, nur ein Statuswechsel
      await stillWaiting(quiet, quietPty);
      quietPty.data('rsync source destination\r\nstatus: work in progress >');
      await stillWaiting(quiet, quietPty); // Text an der Cursorposition endet wie ein Prompt
      quietPty.data('\r\nhost:~$ \r\n'); // auch ein identischer Text ist in der vorherigen Zeile kein Prompt
      await stillWaiting(quiet, quietPty);
      quietPty.data('\x1b[?25lhost:~$ ');
      await stillWaiting(quiet, quietPty); // richtiger Text, Cursor aber absichtlich ausgeblendet
      quietPty.data('\x1b[?25h');
      await until(`!${quiet}?.autoCloseBar.hidden`);
      await js(`${quiet}.sendRaw('sleep 5\\r'); 0`);
      await stillWaiting(quiet, quietPty); // der Nutzer startet vor Ablauf einen weiteren stillen Befehl
      quietPty.data('sleep 5\r\nhost:');
      await until(`${quiet}._closePrompt.parsed === ${quiet}._closePrompt.queued`);
      assert.equal(await js(`${quiet}.autoCloseBar.hidden`), true);
      quietPty.data('~$ ');
      await until(`!${quiet}?.autoCloseBar.hidden`);
      await until(`!${quiet}`);
      assert.equal(quietPty.killed, true);

      await sim(['--local', '--title', 'Custom', '--run', 'cd /tmp', '--close', '0', '--prompt', '^dir:\\S+!\\s*$']);
      await until(`!!document.querySelector('.modal-foot .primary')`);
      await js(`document.querySelector('.modal-foot .primary').click(); 0`);
      await until(`${custom}?.state === 'running'`);
      const customPty = ptys.at(-1);
      customPty.data('dir:home! ');
      await wait(() => customPty.sent.includes('cd /tmp\r'), 'Custom prompt accepted');
      await stillWaiting(custom, customPty);
      customPty.data('cd /tmp\r\ndir:tmp! ');
      await until(`!${custom}`);
      assert.equal(customPty.killed, true);
      verified = true;
      console.log('PASS countdown, cancellation, logging, quit, reconnect, silent command, stale/lookalike prompts, cursor visibility and custom prompt');
      clearTimeout(timeout);
      app.exit(0);
    } catch (e) { console.error(e); clearTimeout(timeout); app.exit(1); }
  });
});
require('../src/main');
