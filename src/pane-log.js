'use strict';
const fs = require('node:fs');
const path = require('node:path');

function logFilename(value) {
  const name = typeof value === 'string' ? value.trim() : '';
  if (!name || name.length > 180 || /[<>:"/\\|?*\x00-\x1f]|[. ]$/.test(name) ||
      /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|$)/i.test(name)) return null;
  return /\.log$/i.test(name) ? name : name + '.log';
}

// Keep parser state across PTY chunks, including OSC titles and terminal color codes.
function plainOutput(log, data) {
  let out = '';
  for (const char of data) {
    const n = char.charCodeAt(0);
    if (log.ansi === 'string' || log.ansi === 'string-esc') {
      if (n === 7 || n === 0x9c || n === 0x18 || n === 0x1a || (log.ansi === 'string-esc' && char === '\\')) log.ansi = '';
      else log.ansi = n === 27 ? 'string-esc' : 'string';
    } else if (n === 27) log.ansi = 'esc';
    else if (n === 0x9b || (log.ansi === 'esc' && char === '[')) log.ansi = 'csi';
    else if ((log.ansi === 'esc' && ']PX^_'.includes(char)) || n === 0x90 || n === 0x98 || (n >= 0x9d && n <= 0x9f)) log.ansi = 'string';
    else if (log.ansi) {
      if (n === 0x18 || n === 0x1a || (n >= (log.ansi === 'csi' ? 0x40 : 0x30) && n <= 0x7e)) log.ansi = '';
      else if (n === 10 || n === 9) out += char;
    } else if (n === 13) {
      out += '\n';
      log.cr = true;
    } else if (n === 10 || n === 9 || (n >= 32 && (n < 127 || n > 159))) {
      if (n !== 10 || !log.cr) out += char;
      log.cr = false;
    }
  }
  return out;
}

class PaneLogs {
  constructor(onError) {
    this.logs = new Map();
    this.onError = onError;
  }

  start(id, dir, name) {
    const file = path.join(dir, name);
    if (this.logs.has(id)) throw new Error('Already logging');
    const fd = fs.openSync(file, 'wx', 0o600);
    this.logs.set(id, { fd, ansi: '', cr: false, pending: '', timer: null });
    return file;
  }

  data(id, data) {
    const log = this.logs.get(id);
    if (!log) return;
    log.pending += plainOutput(log, data);
    if (log.pending.length >= 65536) this.flush(id, log);
    else if (log.pending && !log.timer) log.timer = setTimeout(() => this.flush(id, log), 150);
  }

  flush(id, log) {
    clearTimeout(log.timer);
    log.timer = null;
    if (!log.pending) return;
    const text = log.pending;
    log.pending = '';
    try { fs.writeFileSync(log.fd, text); }
    catch (error) { this.stop(id, error); }
  }

  stop(id, error) {
    const log = this.logs.get(id);
    if (!log) return;
    this.logs.delete(id);
    clearTimeout(log.timer);
    try { if (!error && log.pending) fs.writeFileSync(log.fd, log.pending); }
    catch (e) { error = e; }
    try { fs.closeSync(log.fd); }
    catch (e) { error ||= e; }
    if (error) this.onError(id, error);
  }

  stopAll() { for (const id of this.logs.keys()) this.stop(id); }
}

module.exports = { logFilename, PaneLogs };
