'use strict';

const REGULAR_FILE_ONLY = 'Nur reguläre Dateien können geändert werden (keine symbolischen Links).';
const OWNERSHIP_INPUT = 'Bitte einen gültigen Namen oder eine numerische ID für Eigentümer oder Gruppe eingeben.';
const SFTP_IDS_ONLY = 'Über SFTP bitte UID und GID als Zahlen angeben.';
const FILE_GUARD = `if [ -L "$1" ] || [ ! -f "$1" ]; then printf '%s\\n' '${REGULAR_FILE_ONLY}' >&2; exit 1; fi;`;
const CHMOD_SCRIPT = `${FILE_GUARD} chmod "$2" "$1"`;
const CHOWN_SCRIPT = `${FILE_GUARD}
if [ -z "$2" ]; then chgrp "$3" "$1"
elif [ -z "$3" ]; then chown "$2" "$1"
else chown "$2:$3" "$1"; fi`;

function validateFile(file) {
  if (typeof file !== 'string' || !file.startsWith('/') || file.endsWith('/') || file.includes('\0')) {
    throw new Error('Ungültiger Dateipfad.');
  }
}

function chmodArgs(args) {
  const [file, mode] = Array.isArray(args) ? args : [];
  validateFile(file);
  if (typeof mode !== 'string' || !/^[0-7]{3,4}$/.test(mode) || mode.trim() !== mode) {
    throw new Error('Bitte drei oder vier Oktalziffern (0–7) eingeben, z. B. 644 oder 0755.');
  }
  return [file, mode.padStart(4, '0')];
}

const maxId = 0xfffffffe; // all ones is reserved as an unchanged-ID sentinel
const isId = s => /^[0-9]+$/.test(s) && Number(s) <= maxId;
function chownArgs(args, { numericOnly = false } = {}) {
  const [file, owner, group] = Array.isArray(args) ? args : [];
  validateFile(file);
  const valid = s => typeof s === 'string' && s === s.trim() && (s === '' || isId(s) || /^[A-Za-z_][A-Za-z0-9_.-]*\$?$/.test(s));
  if (!valid(owner) || !valid(group) || (!owner && !group)) throw new Error(OWNERSHIP_INPUT);
  if (numericOnly && [owner, group].some(s => s && !isId(s))) throw new Error(SFTP_IDS_ONLY);
  const normalize = s => isId(s) ? String(Number(s)) : s;
  return [file, normalize(owner), normalize(group)];
}

module.exports = { CHMOD_SCRIPT, CHOWN_SCRIPT, REGULAR_FILE_ONLY, chmodArgs, chownArgs };
