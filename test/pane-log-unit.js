'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { logFilename, PaneLogs } = require('../src/pane-log');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mact-pane-log-unit-'));
const errors = [];
const logs = new PaneLogs((id, error) => errors.push([id, error]));
try {
  for (const bad of ['', '..', '../out', 'folder\\out', 'C:out', 'NUL.log', 'com1.log', 'bad.']) assert.equal(logFilename(bad), null);
  assert.equal(logFilename(' Gerät '), 'Gerät.log');
  assert.equal(logFilename('test.LOG'), 'test.LOG');
  const file = logs.start('one', dir, 'one.log');
  const other = logs.start('two', dir, 'two.log');
  assert.throws(() => logs.start('three', dir, 'one.log'), { code: 'EEXIST' });
  logs.data('one', '\x1b[');
  logs.data('one', '31mRot\x1b[0m\r');
  logs.data('two', 'not in one');
  logs.data('one', '\n\x1b]0;not in log\x1b');
  logs.data('one', '\\Grün\rnext\t🙂');
  logs.stop('one');
  logs.data('one', '\nnot recorded');
  logs.stopAll();
  assert.equal(fs.readFileSync(file, 'utf8'), 'Rot\nGrün\nnext\t🙂');
  assert.equal(fs.readFileSync(other, 'utf8'), 'not in one');
  assert.equal(logs.logs.size, 0);
  assert.deepEqual(errors, []);
  console.log('PASS pane logs: per-session output, split ANSI sequences, new file only, flush on stop');
} finally {
  logs.stopAll();
  fs.rmSync(dir, { recursive: true, force: true });
}
