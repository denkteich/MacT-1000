'use strict';
/* global h, $, toast, openModal, field, inp, sel, api, errText */
/* Generator für SSH-Schlüsselpaare: Menü „SSH-Schlüsselpaar erzeugen…“ und „Erzeugen…“ im Session-Editor (src/ssh-keygen.js). */

const SSH_KEY_TYPES = [
  ['ed25519', 'Ed25519 (empfohlen)'],
  ['rsa-4096', 'RSA, 4096 Bit'], ['rsa-3072', 'RSA, 3072 Bit'], ['rsa-2048', 'RSA, 2048 Bit (nur für ältere Geräte)'],
  ['ecdsa-256', 'ECDSA, 256 Bit'], ['ecdsa-384', 'ECDSA, 384 Bit'], ['ecdsa-521', 'ECDSA, 521 Bit']
];

/** onCreated(datei) läuft nach dem Erzeugen (Session-Editor trägt die Schlüsseldatei ein) */
async function sshKeygenDialog({ onCreated } = {}) {
  if ($('.keygen')) return;
  let suggested = await api.sshKey.suggest('ed25519');
  if ($('.keygen')) return;
  const type = sel('keyType', 'ed25519', SSH_KEY_TYPES);
  const file = inp('keyFile', suggested.file, { class: 'mono' });
  const comment = inp('keyComment', suggested.comment, { maxlength: 200 });
  const pass = inp('keyPass', '', { type: 'password', autocomplete: 'new-password', placeholder: 'leer = ohne Passphrase' });
  const pass2 = inp('keyPass2', '', { type: 'password', autocomplete: 'new-password' });
  const err = h('p', { class: 'hint keygen-err', role: 'alert' });
  let busy = false;

  // Der Vorschlag folgt dem Typ, solange der Name nicht von Hand geändert wurde
  type.addEventListener('change', async () => {
    const wanted = type.value, next = await api.sshKey.suggest(wanted);
    if (type.value !== wanted) return;
    if (file.value === suggested.file) file.value = next.file;
    suggested = next;
  });
  const browse = h('button', { class: 'btn small', type: 'button', title: 'Speicherort wählen', onclick: async () => {
    const f = await api.sshKey.pickFile(file.value);
    if (f) file.value = f;
  } }, '…');

  async function create() {
    if (busy) return false;
    if (pass.value !== pass2.value) { err.textContent = 'Die beiden Passphrasen stimmen nicht überein.'; pass2.focus(); return false; }
    busy = true; err.textContent = 'Schlüsselpaar wird erzeugt…';
    let r;
    try { r = await api.sshKey.create({ type: type.value, file: file.value, comment: comment.value, passphrase: pass.value }); }
    catch (e) { r = { ok: false, error: errText(e) }; }
    busy = false;
    err.textContent = r.ok ? '' : r.error;
    if (!r.ok) return false;
    if (onCreated) onCreated(r.file);
    sshKeyResult(r);
  }

  openModal({ title: 'SSH-Schlüsselpaar erzeugen', width: 560, body: h('div', { class: 'keygen' },
    field('Typ', type),
    field('Speichern unter', h('span', { class: 'with-btn' }, file, browse), 'Der öffentliche Schlüssel kommt mit der Endung .pub daneben. Vorhandene Dateien werden nicht überschrieben.'),
    field('Kommentar', comment, 'Steht im öffentlichen Schlüssel und hilft, ihn auf dem Server wiederzuerkennen.'),
    h('div', { class: 'grid2' }, field('Passphrase', pass), field('Wiederholen', pass2)),
    h('p', { class: 'hint' }, 'Ohne Passphrase kann jeder den Schlüssel benutzen, der die Datei in die Hand bekommt. MacT-1000 speichert die Passphrase nicht. Eine vergessene lässt sich nicht wiederherstellen.'),
    err), buttons: [
    { label: 'Abbrechen', click: () => {} },
    { label: 'Erzeugen', cls: 'primary', click: create }] });
}

function sshKeyResult(r) {
  const pub = h('textarea', { class: 'mono keygen-pub', name: 'keyPublic', rows: 4, readonly: true, spellcheck: 'false', 'aria-label': 'Öffentlicher Schlüssel' }, r.publicKey);
  pub.addEventListener('focus', () => pub.select());
  openModal({ title: 'SSH-Schlüsselpaar erzeugt', width: 600, body: h('div', { class: 'keygen-result' },
    field('Privater Schlüssel (nicht weitergeben)', h('code', { 'data-nt': true }, r.path)),
    field('Fingerabdruck', h('code', { 'data-nt': true }, r.fingerprint)),
    field('Öffentlicher Schlüssel', pub, 'Diese Zeile gehört auf den Server, unter Linux und macOS in die Datei ~/.ssh/authorized_keys.'),
    r.secure ? null : h('p', { class: 'hint warn' }, 'Die Zugriffsrechte der Datei ließen sich nicht einschränken. SSH lehnt den Schlüssel dort möglicherweise ab. Am besten im Ordner ~/.ssh speichern.')), buttons: [
    { label: 'Schließen', click: () => {} },
    { label: 'Öffentlichen Schlüssel kopieren', cls: 'primary', click: () => { api.writeClipboard(r.publicKey); toast('Öffentlicher Schlüssel kopiert'); return false; } }] });
}
