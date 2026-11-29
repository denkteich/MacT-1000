'use strict';
const os = require('os');

function splitArgs(str, win = process.platform === 'win32') {
  // einfache Shell-artige Argumentzerlegung mit Quotes (unter Windows sind Backslashes Pfadtrenner)
  const out = []; let cur = ''; let q = null; let has = false;
  for (let i = 0; i < (str || '').length; i++) {
    const c = str[i];
    if (q) { if (c === q) q = null; else if (!win && c === '\\' && q === '"' && i + 1 < str.length) cur += str[++i]; else cur += c; }
    else if (c === '"' || c === "'") { q = c; has = true; }
    else if (!win && c === '\\' && i + 1 < str.length) { cur += str[++i]; has = true; }
    else if (/\s/.test(c)) { if (cur || has) { out.push(cur); cur = ''; has = false; } }
    else { cur += c; has = true; }
  }
  if (cur || has) out.push(cur);
  return out;
}

function expandHome(p) { return p ? p.replace(process.platform === 'win32' ? /^~(?=[\\/]|$)/ : /^~(?=\/|$)/, os.homedir()) : p; }

// Only options also understood by scp; do not mistake a different option's value for a flag.
function fileSshArgs(extraArgs) {
  const words = splitArgs(extraArgs);
  const args = [];
  for (let i = 0; i < words.length; i++) {
    const m = /^-([oFi])(.+)?$/.exec(words[i]);
    if (m) {
      const value = m[2] || words[++i];
      if (value) args.push(`-${m[1]}`, m[1] === 'o' ? value : expandHome(value));
    } else if (/^-[BbcDEeIJLlmOPpQRSWw]$/.test(words[i])) i++;
  }
  return args;
}

module.exports = { splitArgs, expandHome, fileSshArgs };
