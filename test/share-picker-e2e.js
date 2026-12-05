'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { app } = require('electron');
const { ShareHost, writeKnown, knownFile } = require('../src/share');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mact-share-picker-'));
const host = '127.0.0.1';
const password = 'test-picker-only';
app.setPath('userData', dir);
process.env.MACT_UPDATE_DELAY = '600000';
const pty = require.resolve('node-pty');
const noop = () => {};
require.cache[pty] = { id: pty, filename: pty, loaded: true,
  exports: { spawn: () => ({ onData: noop, onExit: noop, resize: noop, write: noop, kill: noop }) } };

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on('error', reject);
    server.listen(0, host, () => {
      const { port } = server.address();
      server.close(error => error ? reject(error) : resolve(port));
    });
  });
}

app.on('browser-window-created', (_event, win) => {
  win.webContents.once('did-finish-load', async () => {
    const js = code => win.webContents.executeJavaScript(code);
    async function until(fn, label) {
      const deadline = Date.now() + 7000;
      while (Date.now() < deadline) {
        if (await fn()) return;
        await new Promise(resolve => setTimeout(resolve, 40));
      }
      throw new Error(label);
    }
    let remote, status = 1;
    try {
      const port = await freePort();
      remote = new ShareHost({
        hostKeyFile: path.join(dir, 'server-key'),
        settings: () => ({ sharePort: port, shareBind: host }),
        emit: noop, write: noop, snapshot: async () => ({ data: '', seq: 0, cols: 80, rows: 24 })
      });
      const original = await remote.add({ sid: 'a', name: 'Original', type: 'local', password });
      const sameName = await remote.add({ sid: 'b', name: 'Gleich', type: 'local', password });
      const third = await remote.add({ sid: 'c', name: 'Dritte', type: 'local', password });
      await remote.add({ sid: 'secret', name: 'Excluded', type: 'local', password: 'a-different-password' });
      writeKnown(knownFile(), { [`${host}:${port}`]: remote.fingerprint() });
      await until(() => js(`typeof S !== 'undefined' && S.tabs.length > 0`), 'App loaded');
      const connect = (name, shareName) => js(`createTab(${JSON.stringify({ type: 'share', host, port, password, name, shareName })}); 0`);
      await connect('First viewer', 'Original');
      await until(() => js(`[...S.panes.values()].some(p => p.cfg?.name === 'First viewer' && p.shareView?.name === 'Original')`), 'First viewer attached');
      remote.update(original.id, { name: 'Gleich' });
      const options = () => js(`[...document.querySelectorAll('select[name=pick] option')].map(o => [o.value, o.textContent])`);
      const selected = () => js(`$('select[name=pick]').value`);
      const openPicker = async (label) => {
        await connect(label);
        await until(() => js(`!!$('select[name=pick]')`), 'Picker open');
      };
      const marker = process.env.MACT_LANG === 'en' ? 'already connected' : 'bereits verbunden';
      await openPicker('Second viewer');
      assert.deepEqual(await options(), [[sameName.id, 'Gleich'], [third.id, 'Dritte'], [original.id, `Gleich (${marker})`]]);
      assert.equal(await selected(), sameName.id, 'Unconnected share preselected');
      await js(`$('.modal-foot .primary').click(); 0`);
      await until(() => remote.list().find(s => s.id === sameName.id).viewers.length === 1, 'Second viewer joined the right share');
      await until(() => js(`[...S.panes.values()].some(p => p.cfg?.name === 'Second viewer' && p.shareView?.name === 'Gleich')`), 'Second viewer attached');
      await js(`closePane([...S.panes.values()].find(p => p.cfg?.name === 'First viewer')); 0`);
      await until(() => remote.list().find(s => s.id === original.id).viewers.length === 0, 'First viewer disconnected');
      await openPicker('Third viewer');
      assert.deepEqual(await options(), [[original.id, 'Gleich'], [third.id, 'Dritte'], [sameName.id, `Gleich (${marker})`]]);
      assert.equal(await selected(), original.id, 'Disconnected share no longer marked');
      await js(`$('.modal-head .x').click(); 0`);
      console.log('PASS share picker: only matching shares, stable order, distinct IDs for equal labels, localized active marker, disconnect updates');
      status = 0;
    } catch (e) { console.error(e); }
    finally {
      try { await remote?.stopAll(); } catch (_) {}
      fs.rmSync(dir, { recursive: true, force: true });
      app.exit(status);
    }
  });
});
require('../src/main');
