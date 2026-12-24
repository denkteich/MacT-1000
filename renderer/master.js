'use strict';
/* global S, h, $, toast, openModal, field, inp, confirmDialog, api, errText, reloadFromShared */
/**
 * Masterpasswort: Abfrage beim Start (mit Zeitlimit), Festlegen beim ersten Speichern eines Passworts,
 * Ändern, Sperren, Zurücksetzen.
 */
const MASTER = { status: { configured: false, unlocked: false, locked: false, timeout: 30 } };
const MASTER_MIN = 8;

function renderMasterIndicator() {
  const el = $('#master-ind');
  if (el) el.hidden = !MASTER.status.locked;
}
async function refreshMasterStatus() {
  try { MASTER.status = await api.master.status(); } catch (_) {}
  renderMasterIndicator();
  return MASTER.status;
}
const masterPwInput = (name, attrs = {}) => inp(name, '', { type: 'password', autocomplete: 'off', ...attrs });

/**
 * Gemeinsames Gerüst: run() prüft/speichert und liefert { ok, error }.
 * timeout (Sekunden): läuft ohne Eingabe ab → Dialog schließt sich; jede Eingabe startet die Zeit neu.
 * Ergebnis: true = entsperrt, false = abgebrochen, 'timeout' = Zeit abgelaufen
 */
function masterModal({ title, nodes, okLabel, cancelLabel = 'Abbrechen', run, timeout = 0, countText, extra = [] }) {
  return new Promise((resolve) => {
    let result = false, timer = null, busy = false, end = 0;
    const err = h('p', { class: 'hint master-err', role: 'alert' }, '');
    const count = h('p', { class: 'hint master-count' }, '');
    const body = h('div', { class: 'master-form' }, ...nodes, err, timeout ? count : null);
    const restart = () => { end = Date.now() + timeout * 1000; tick(); };
    const tick = () => {
      if (busy) return;
      const left = Math.ceil((end - Date.now()) / 1000);
      if (left <= 0) { result = 'timeout'; clearInterval(timer); m.close(); return; }
      count.textContent = countText(left);
    };
    const m = openModal({ title, width: 460, body, buttons: [
      ...extra.map(b => ({ ...b, click: () => b.click(() => m.close()) })),
      { label: cancelLabel, click: () => {} },
      { label: okLabel, cls: 'primary', click: async () => {
        if (busy) return false;
        busy = true; err.textContent = '';
        let r;
        try { r = await run(body); } catch (e) { r = { ok: false, error: errText(e) }; }
        busy = false;
        if (r && r.ok) { result = true; return; }
        err.textContent = (r && r.error) || '';
        if (timeout && timer) restart();
        const f = body.querySelector('input[type=password]');
        if (f) { f.focus(); f.select(); }
        return false;
      } }
    ], onClose: () => { clearInterval(timer); refreshMasterStatus().then(() => resolve(result)); } });
    if (timeout) { body.addEventListener('input', restart); timer = setInterval(tick, 250); restart(); }
  });
}

function masterUnlockDialog({ timeout = 0, reason = '' } = {}) {
  const pw = masterPwInput('masterPw');
  return masterModal({
    title: 'Masterpasswort eingeben', okLabel: 'Entsperren', cancelLabel: timeout ? 'Ohne Passwörter weiter' : 'Abbrechen', timeout,
    countText: (n) => `Ohne Eingabe geht es in ${n} s ohne gespeicherte Passwörter weiter.`,
    nodes: [
      h('p', { class: 'hint' }, reason === 'save' ? 'Zum Speichern von Passwörtern wird das Masterpasswort benötigt.' : 'Das Masterpasswort gibt die gespeicherten Passwörter bis zum Beenden von MacT-1000 frei.'),
      field('Masterpasswort', pw)],
    extra: timeout ? [] : [{ label: 'Vergessen…', cls: 'danger', click: (close) => masterResetDialog(close) }],
    run: async () => (pw.value ? api.master.unlock(pw.value) : { ok: false, error: 'Bitte das Masterpasswort eingeben.' })
  });
}

function masterNewCheck(a, b) {
  if (a.length < MASTER_MIN) return `Das Masterpasswort muss mindestens ${MASTER_MIN} Zeichen haben.`;
  if (a !== b) return 'Die beiden Eingaben stimmen nicht überein.';
  return '';
}
function masterSetupDialog({ timeout = 0, reason = '' } = {}) {
  const pw = masterPwInput('masterNew', { autocomplete: 'new-password', placeholder: `mind. ${MASTER_MIN} Zeichen` });
  const pw2 = masterPwInput('masterNew2', { autocomplete: 'new-password' });
  return masterModal({
    title: 'Masterpasswort festlegen', okLabel: 'Festlegen', cancelLabel: timeout ? 'Später' : 'Abbrechen', timeout,
    countText: (n) => `Ohne Eingabe geht es in ${n} s ohne Masterpasswort weiter.`,
    nodes: [
      h('p', { class: 'hint' }, reason === 'start'
        ? 'Gespeicherte Passwörter werden ab dieser Version mit einem Masterpasswort geschützt. Die vorhandenen werden dabei übernommen. Neue lassen sich erst danach speichern.'
        : 'Zum Speichern von Passwörtern wird ein Masterpasswort benötigt. MacT-1000 fragt es bei jedem Start ab.'),
      field('Neues Masterpasswort', pw), field('Wiederholen', pw2),
      h('p', { class: 'hint warn' }, 'Ein vergessenes Masterpasswort lässt sich nicht wiederherstellen. Die gespeicherten Passwörter wären dann verloren.')],
    run: async () => { const e = masterNewCheck(pw.value, pw2.value); return e ? { ok: false, error: e } : api.master.setup(pw.value); }
  });
}
function masterChangeDialog() {
  const old = masterPwInput('masterPw');
  const pw = masterPwInput('masterNew', { autocomplete: 'new-password', placeholder: `mind. ${MASTER_MIN} Zeichen` });
  const pw2 = masterPwInput('masterNew2', { autocomplete: 'new-password' });
  return masterModal({
    title: 'Masterpasswort ändern', okLabel: 'Ändern',
    nodes: [field('Bisheriges Masterpasswort', old), field('Neues Masterpasswort', pw), field('Wiederholen', pw2)],
    extra: [
      { label: 'Vergessen…', cls: 'danger', click: (close) => masterResetDialog(close) },
      { label: 'Jetzt sperren', click: async () => { await api.master.lock(); toast('Gespeicherte Passwörter gesperrt'); } }],
    run: async () => {
      const e = masterNewCheck(pw.value, pw2.value);
      if (e) return { ok: false, error: e };
      const r = await api.master.change(old.value, pw.value);
      if (r.ok) toast('Masterpasswort geändert');
      return r;
    }
  });
}
async function masterResetDialog(close) {
  if (!(await confirmDialog('Masterpasswort zurücksetzen', 'Alle auf diesem Rechner gespeicherten Passwörter und die Team-Passphrase werden endgültig gelöscht. Sessions, Ordner und Einstellungen bleiben erhalten. Danach kannst du ein neues Masterpasswort festlegen. Fortfahren?', 'Passwörter löschen'))) return false;
  await api.master.reset();
  close();
  toast('Masterpasswort zurückgesetzt, gespeicherte Passwörter gelöscht', 5000);
  return false; // schon geschlossen
}

/** Menü „Masterpasswort…“: je nach Zustand festlegen, entsperren oder ändern */
async function masterDialog() {
  if ($('.master-form')) return;
  const st = await refreshMasterStatus();
  if (st.unlocked) return masterChangeDialog();
  if (await (st.configured ? masterUnlockDialog() : masterSetupDialog()) === true) toast(st.configured ? 'Gespeicherte Passwörter entsperrt' : 'Masterpasswort festgelegt');
}

/** Beim Programmstart, bevor Sessions geladen und Aufrufe von außen ausgeführt werden */
async function masterStartup() {
  api.master.onAsk(async ({ reqId, reason }) => {
    try {
      const st = await refreshMasterStatus();
      if (!st.unlocked) await (st.configured ? masterUnlockDialog({ reason }) : masterSetupDialog({ reason }));
    } finally { api.master.answer(reqId); }
  });
  const st = await refreshMasterStatus();
  if (st.unlocked || (!st.configured && !st.stored)) return;
  const r = await (st.configured ? masterUnlockDialog({ timeout: st.timeout }) : masterSetupDialog({ timeout: st.timeout, reason: 'start' }));
  if (r !== true && st.configured) toast('Gespeicherte Passwörter sind gesperrt. Entsperren über das Menü „Masterpasswort…“.', 6000);
}
function initMaster() {
  const el = $('#master-ind');
  if (el) el.addEventListener('click', () => masterDialog());
}
