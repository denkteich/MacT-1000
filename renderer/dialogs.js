'use strict';
/* Modale Dialoge: Session-Editor, Multi-Paste, Einstellungen, Bestätigung */

function openModal({ title, body, buttons, width = 560, onClose, beforeClose, enterConfirms = false }) {
  const root = $('#modal-root');
  const backdrop = h('div', { class: 'modal-backdrop' });
  const footer = h('div', { class: 'modal-foot' });
  const box = h('div', { class: 'modal', style: { width: width + 'px' } },
    h('div', { class: 'modal-head' }, h('span', null, title), h('button', { class: 'x', title: 'Schließen', onclick: () => dismiss() }, '×')),
    h('div', { class: 'modal-body' }, body),
    footer);
  backdrop.appendChild(box);
  root.appendChild(backdrop);
  const prevFocus = document.activeElement;
  function close(result) {
    backdrop.remove();
    document.removeEventListener('keydown', onKey, true);
    onClose && onClose(result);
    if (prevFocus && prevFocus.focus) setTimeout(() => prevFocus.focus(), 0);
  }
  /** Schließen per × oder Esc; beforeClose kann es verhindern (ungespeicherte Änderungen) */
  async function dismiss() { if (!beforeClose || await beforeClose()) close(); }
  for (const b of buttons || []) {
    footer.appendChild(h('button', { class: 'btn ' + (b.cls || ''), onclick: async () => { const r = await b.click(close); if (r !== false && b.closes !== false) close(r); } }, b.label));
  }
  function onKey(e) {
    if (root.lastElementChild !== backdrop) return; // darüber liegt ein weiterer Dialog (z. B. Makro aus dem Session-Editor)
    if (e.key === 'Escape') { e.stopPropagation(); dismiss(); }
    if (e.key === 'Enter' && e.repeat) return;
    if (e.key === 'Enter' && enterConfirms && !(e.target.tagName === 'BUTTON' && box.contains(e.target) && !e.target.classList.contains('primary'))) {
      // z.B. Schließen-Rückfrage: Enter bestätigt immer (auch wenn der Fokus noch im Terminal lag)
      const primary = footer.querySelector('.primary');
      if (primary) { e.preventDefault(); e.stopPropagation(); primary.click(); }
      return;
    }
    if (e.key === 'Enter' && (e.metaKey || (IS_WIN && e.ctrlKey) || (e.target.tagName === 'INPUT' && !['checkbox', 'color'].includes(e.target.type)))) {
      const primary = footer.querySelector('.primary');
      if (primary) { e.preventDefault(); primary.click(); }
    }
  }
  document.addEventListener('keydown', onKey, true);
  if (enterConfirms && document.activeElement && document.activeElement.blur) document.activeElement.blur(); // Enter nicht mehr ans Terminal
  setTimeout(() => { const f = box.querySelector('[autofocus], input:not([type=checkbox]), textarea, select') || (enterConfirms && footer.querySelector('.primary')); f && f.focus(); }, 30);
  return { close, box };
}

function confirmDialog(title, text, okLabel = 'OK', { enterConfirms = false } = {}) {
  return new Promise((resolve) => {
    let ok = false;
    openModal({ title, width: 420, enterConfirms, body: h('p', { class: 'confirm-text' }, text),
      buttons: [{ label: 'Abbrechen', click: () => {} }, { label: okLabel, cls: 'primary', click: () => { ok = true; } }],
      onClose: () => resolve(ok) });
  });
}

/* ---------- Formular-Helfer ---------- */
function field(label, input, hint) {
  return h('label', { class: 'field' }, h('span', { class: 'lbl' }, label), input, hint ? h('span', { class: 'hint' }, hint) : null);
}
function inp(name, value, attrs = {}) { return h('input', { name, value: value ?? '', spellcheck: 'false', ...attrs }); }
function sel(name, value, options) {
  const s = h('select', { name });
  for (const o of options) {
    const [v, l] = Array.isArray(o) ? o : [o, o];
    const opt = h('option', { value: v }, l);
    if (String(v) === String(value ?? '')) opt.selected = true;
    s.appendChild(opt);
  }
  return s;
}
function chk(name, checked, label) {
  const c = h('input', { type: 'checkbox', name });
  c.checked = !!checked;
  return h('label', { class: 'check' }, c, h('span', null, label));
}
function readForm(root) {
  const o = {};
  for (const el of $$('input[name], select[name], textarea[name]', root)) {
    if (el.type === 'checkbox') o[el.name] = el.checked;
    else if (el.type === 'number') o[el.name] = el.value === '' ? '' : Number(el.value);
    else o[el.name] = el.value;
  }
  return o;
}

async function paneLogDialog(pane, id) {
  const { dir, desktop } = await api.paneLog.locations();
  const isCurrent = () => S.panes.has(pane.id) && pane.sessionId === id && pane.state === 'running';
  if (!isCurrent()) return;
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const safeTitle = [...pane.title.replace(/[^\p{L}\p{N}_.@-]+/gu, '_')].slice(0, 45).join('');
  const name = inp('logFilename', `pane-${safeTitle}-${stamp}.log`, { maxlength: 180, autofocus: true });
  const folder = inp('logFolder', dir, { readonly: true });
  const message = h('p', { class: 'pane-log-error', role: 'alert', hidden: true });
  const showError = (text, detail) => { message.textContent = tx(text) + (detail ? ` (${detail})` : ''); message.hidden = false; };
  const setFolder = (target) => { folder.value = target; message.hidden = true; };
  let busy = false, closed = false, startBtn;
  const setBusy = (value) => { busy = value; startBtn.disabled = browse.disabled = desktopBtn.disabled = value; };
  const browse = h('button', { type: 'button', class: 'btn', onclick: async () => {
    setBusy(true);
    try { const selected = await api.paneLog.browse(folder.value); if (selected) setFolder(selected); }
    catch (_) { showError('Zielordner konnte nicht ausgewählt werden.'); }
    finally { setBusy(false); }
  } }, 'Durchsuchen…');
  const desktopBtn = h('button', { type: 'button', class: 'btn', 'data-pane-log-desktop': true, onclick: () => setFolder(desktop) },
    IS_WIN ? 'Desktop (Strg+D)' : 'Desktop (⌘D)');
  await new Promise(resolve => {
    const { box } = openModal({
      title: 'Pane-Protokoll speichern',
      body: h('div', null, field('Dateiname', name), field('Zielordner', folder),
        h('div', { class: 'pane-log-locations' }, browse, desktopBtn),
        h('p', { class: 'hint' }, 'Ab dem Start wird nur neue Terminalausgabe als Klartext gespeichert.'), message),
      buttons: [
        { label: 'Abbrechen', click: () => {} },
        { label: 'Protokoll starten', cls: 'primary', click: async () => {
          if (busy) return false;
          if (!isCurrent()) return;
          setBusy(true);
          try {
            const r = await api.paneLog.start(id, folder.value, name.value);
            if (r.error) { showError(r.error, r.detail); return false; }
            if (closed || !isCurrent()) { api.paneLog.stop(id); return; }
            pane.logFile = r.file;
            pane.updateLogUi();
          } catch (_) {
            showError('Protokolldatei konnte nicht geöffnet werden.');
            return false;
          } finally { setBusy(false); }
        } }
      ],
      onClose: () => { closed = true; resolve(); }
    });
    startBtn = $('.modal-foot .primary', box);
    box.addEventListener('keydown', (event) => {
      const shortcut = IS_WIN ? event.ctrlKey && !event.metaKey : event.metaKey && !event.ctrlKey;
      if (shortcut && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'd') {
        event.preventDefault();
        event.stopPropagation();
        if (!busy) setFolder(desktop);
      }
    });
    name.focus();
  });
}

/**
 * Banner vor dem Login bestätigen (SSH, Telnet, seriell): Die Session bekommt ein Banner-Makro (bannerMacroId),
 * das nach jedem Verbinden läuft. Auswahl: Vorgabe (Palo Alto), vorhandene Banner-Makros (eigene, aufgezeichnete),
 * manuell (Abfrage + Antwort → neues Makro beim Speichern) oder „beim ersten Verbinden aufzeichnen“ (bannerRecord).
 * Das Makro steht unter Makros und lässt sich hier mit „Makro bearbeiten…“ ändern (macros.js).
 */
function bannerBlock(cfg) {
  const prompt = inp('bannerPrompt', cfg.bannerPrompt ?? cfg.banner?.prompt ?? '', { placeholder: 'Text der Abfrage, z.B. … (yes/no) :' });
  const answer = inp('bannerAnswer', cfg.bannerAnswer ?? cfg.banner?.answer ?? '', { placeholder: 'z.B. yes' });
  const short = (x) => (x.length > 90 ? x.slice(0, 89) + '…' : x);
  const presetSel = h('select', { name: 'bannerChoice', 'data-banner-preset': '' });
  const editBtn = h('button', { class: 'btn small', type: 'button', 'data-banner-edit': '' }, 'Makro bearbeiten…');
  const detail = h('div', { class: 'grid2' }, field('Abfrage', prompt), field('Antwort (wird mit Enter gesendet)', answer));
  const info = h('p', { class: 'hint banner-info' });
  let choices = [];
  const fill = (value) => {
    choices = bannerChoices();
    // gewähltes Makro auch anbieten, wenn es nicht (mehr) als Banner-Makro markiert ist
    const extra = String(value || '').startsWith('mac:') && !choices.some(c => c.value === value) && findMacro(value.slice(4));
    if (extra) choices.push({ value, label: `${extra.name}: ${bannerMacroSummary(extra)}`, macro: extra });
    presetSel.textContent = '';
    presetSel.append(h('option', { value: '' }, '– keine –'),
      ...choices.map(c => h('option', { value: c.value }, short(c.label))),
      h('option', { value: 'manual' }, 'Manuell eingeben…'),
      h('option', { value: 'record' }, 'Beim ersten Verbinden aufzeichnen…'));
    presetSel.value = [...presetSel.options].some(o => o.value === value) ? value : '';
  };
  const choice = () => choices.find(c => c.value === presetSel.value) || null;
  const show = () => {
    const v = presetSel.value, c = choice();
    detail.hidden = v !== 'manual';
    editBtn.hidden = v === '' || v === 'record';
    info.hidden = v === '' || v === 'manual';
    if (v === 'record') info.textContent = tx('Beim nächsten Verbinden startet die Aufzeichnung. Beantworte die Abfrage wie gewohnt und beende die Aufzeichnung mit ⇧⌘R oder einem Klick auf „● Aufnahme“. Das Makro wird danach in dieser Session hinterlegt.');
    else if (c && c.macro) {
      const n = S.sessions.filter(x => x.bannerMacroId === c.macro.id && x.id !== cfg.id).length;
      info.textContent = tx('Makro „{}“').replace('{}', c.macro.name) + ' · ' + (c.macro.steps || []).length + ' ' + tx('Schritte') + (n ? ' · ' + tx('auch in {} weiteren Session(s) verwendet').replace('{}', n) : '');
    } else if (c && c.preset) info.textContent = tx('Vorgabe – beim Speichern wird daraus das Makro „{}“.').replace('{}', bannerName(c.preset.name));
  };
  // Abfrage/Antwort einer Vorgabe bzw. eines einfachen Banner-Makros zuordnen
  const matchManual = () => {
    if (!prompt.value.trim()) return;
    const k = bannerKey({ prompt: prompt.value, answer: answer.value });
    const c = choices.find(x => { const sp = x.macro ? bannerSpecOf(x.macro) : x.preset; return sp && bannerKey(sp) === k; });
    if (c) { presetSel.value = c.value; show(); }
  };
  let initial = cfg.bannerChoice;
  if (initial === undefined) {
    if (cfg.bannerRecord) initial = 'record';
    else if (cfg.bannerMacroId) initial = 'mac:' + cfg.bannerMacroId;
    else if (cfg.banner && cfg.banner.prompt) initial = 'manual';
    else initial = '';
  }
  fill(initial);
  if (initial === 'manual') matchManual();
  presetSel.addEventListener('change', () => { show(); if (presetSel.value === 'manual') prompt.focus(); });
  answer.addEventListener('change', matchManual);
  prompt.addEventListener('change', matchManual);
  // Makro im Session-Editor bearbeiten (Vorgabe/manuell wird dafür zuerst als Makro angelegt)
  editBtn.addEventListener('click', async () => {
    const v = presetSel.value, c = choice();
    let id = c && c.macro ? c.macro.id : null;
    if (!id && c && c.preset) id = await ensureBannerMacro({ ...c.preset, preset: c.preset.key }, bannerName(c.preset.name));
    if (!id && v === 'manual') {
      if (!prompt.value.trim()) { toast('Bitte zuerst die Abfrage eintragen'); prompt.focus(); return; }
      const title = sessionTitle({ ...cfg, ...readForm(presetSel.closest('.session-form') || document) });
      id = await ensureBannerMacro({ prompt: prompt.value.trim(), answer: answer.value }, bannerName(title));
    }
    const m = id && findMacro(id);
    if (!m) return;
    fill('mac:' + id); show();
    macroEditor(m, { onSaved: (saved) => { if (saved) { fill('mac:' + saved.id); show(); } } });
  });
  show();
  return h('div', { class: 'banner-block' }, h('hr'),
    field('Banner vor dem Login bestätigen', h('div', { class: 'banner-row' }, presetSel, editBtn),
      'Ein Makro beantwortet die Abfrage nach jedem Verbinden. Es steht auch unter Makros. Manuelle Einträge und Aufzeichnungen werden danach als weitere Vorgabe angeboten.'),
    info, detail);
}

/**
 * Weitere Passwörter der Session für Makros: Liste { name, password }, in Makros dieser Session als {{Name}}.
 * Das gespeicherte Passwort der Session (SSH, Telnet) ist dort {{Passwort}}. Gespeichert verschlüsselt nur auf
 * diesem Rechner (S.sessionPw → session-passwords.json, wie die Ordner-Passwörter).
 */
const MACRO_PW_TYPES = ['ssh', 'telnet', 'serial', 'local', 'command'];
const MAIN_PW_NAMES = ['passwort', 'password'];
function macroPwBlock(cfg) {
  const src = cfg._macroPw !== undefined ? cfg._macroPw : ((cfg.id && S.sessionPw && S.sessionPw[cfg.id]) || []);
  const list = src.map(x => ({ ...x }));
  const hasMain = ['ssh', 'telnet'].includes(cfg.type);
  const rows = h('div', { class: 'macro-pw-rows' });
  const render = () => {
    rows.textContent = '';
    list.forEach((x, i) => {
      const name = h('input', { class: 'mp-name mono', value: x.name || '', spellcheck: 'false', autocomplete: 'off', placeholder: hasMain ? 'Name, z. B. Enable' : 'Name, z. B. Passwort', oninput: (e) => { x.name = e.target.value; } });
      const pw = h('input', { class: 'mp-pw', type: 'password', value: x.password || '', autocomplete: 'new-password', placeholder: x.locked ? 'gesperrt – neu eingeben' : 'Passwort', oninput: (e) => { x.password = e.target.value; } });
      rows.append(h('div', { class: 'macro-pw-row' },
        h('span', { class: 'mini' }, '{{'), name, h('span', { class: 'mini' }, '}}'), pw,
        h('button', { class: 'p-btn', type: 'button', title: 'Entfernen', onclick: () => { list.splice(i, 1); render(); } }, '×')));
    });
  };
  render();
  const add = h('button', { class: 'btn small', type: 'button', 'data-macro-pw-add': '', onclick: () => {
    list.push({ name: '', password: '' }); render();
    setTimeout(() => { const n = rows.querySelectorAll('.mp-name'); n.length && n[n.length - 1].focus(); }, 0);
  } }, '+ Passwort hinzufügen');
  const block = h('div', { class: 'macro-pw-block', 'data-macro-pw': '' }, h('hr'),
    field('Passwörter für Makros', h('div', null, rows, add),
      hasMain
        ? 'Das gespeicherte Passwort oben steht in Makros dieser Session als {{Passwort}} zur Verfügung, weitere Passwörter hier unter eigenem Namen, z. B. {{Enable}}. Sie werden beim Start nicht abgefragt.'
        : 'In Makros dieser Session als {{Name}} verwendbar, z. B. {{Passwort}} für den Login an der Konsole. Sie werden beim Start nicht abgefragt.'),
    h('p', { class: 'hint' }, pwStorageHint()));
  block._macroPw = list;
  return block;
}
/** Prüft die weiteren Passwörter (Name gesetzt, eindeutig, ohne {}), gibt eine Fehlermeldung oder null zurück */
function macroPwError(list, type) {
  const seen = new Set();
  for (const x of list || []) {
    const n = String(x.name || '').trim();
    if (!n) return tx('Bitte für jedes weitere Passwort einen Namen angeben');
    if (/[{}]/.test(n) || n.length > 64) return tx('Ungültiger Name für ein Passwort: {}').replace('{}', n);
    if (seen.has(n)) return tx('Der Name {} ist doppelt vergeben').replace('{}', '{{' + n + '}}');
    if (['ssh', 'telnet'].includes(type) && MAIN_PW_NAMES.includes(n.toLowerCase())) return tx('{{Passwort}} ist das gespeicherte Passwort der Session – bitte einen anderen Namen wählen');
    if (!x.password && !x.locked) return tx('Bitte das Passwort für {} eingeben').replace('{}', '{{' + n + '}}');
    seen.add(n);
  }
  return null;
}

const SERIAL_PROFILES = [
  { label: '115200 / 8 / N / 1', baudRate: 115200, dataBits: 8, parity: 'none', stopBits: 1 },
  { label: '9600 / 8 / N / 1', baudRate: 9600, dataBits: 8, parity: 'none', stopBits: 1 }
];
const BAUD_RATES = [300, 1200, 2400, 4800, 9600, 14400, 19200, 38400, 57600, 115200, 230400, 460800, 921600];

/**
 * Session-Editor. mode: 'new' | 'edit' | 'connect'
 * Ergebnis via onSubmit({cfg, save, connect})
 */
async function sessionDialog({ cfg, mode = 'new', folders = [], onSubmit }) {
  cfg = clone(cfg || { type: 'ssh' });
  const typeSel = sel('type', cfg.type, Object.entries(TYPE_META).filter(([k]) => k !== 'command').map(([k, m]) => [k, m.label]).concat([['command', 'Eigener Befehl']]));
  const common = h('div', { class: 'grid2' },
    field('Typ', typeSel),
    field('Name', inp('name', cfg.name, { placeholder: 'optional, z.B. core-sw01' })),
    field('Ordner', (() => {
      const i = inp('folder', cfg.folder, { placeholder: 'optional, z.B. Rechenzentrum/Core (/ = Unterordner)', list: 'folder-list' });
      return h('span', { class: 'contents' }, i, h('datalist', { id: 'folder-list' }, folders.map(f => h('option', { value: f }))));
    })()),
    field('Farbe', sel('color', cfg.color || '', [['', 'Standard'], ['#e06c75', 'Rot'], ['#e5c07b', 'Gelb'], ['#98c379', 'Grün'], ['#61afef', 'Blau'], ['#c678dd', 'Lila']])),
    field('Makro nach dem Verbinden', sel('macroId', cfg.macroId || '', [['', '– keins –'], ...(typeof macroList === 'function' ? macroList() : []).map(m => [m.id, m.name])]))
  );
  const specific = h('div', { class: 'specific' });
  const body = h('div', { class: 'session-form' }, common, h('hr'), specific);
  // Platzhalter zeigt, wenn das Standard-Passwort des Ordners greift
  function fpwPh(def, folder = cfg.folder) {
    const f = typeof folderPwFor === 'function' ? folderPwFor(folder) : null;
    return f ? tx(`leer = Standard-Passwort des Ordners „${folderLabel(f.folder)}“`) : tx(def);
  }
  const folderIn = $('input[name=folder]', common);
  if (folderIn) folderIn.addEventListener('input', () => {
    for (const el of $$('input[name=password][data-ph]', specific)) if (el.dataset.ph) el.placeholder = fpwPh(el.dataset.ph, folderIn.value);
  });

  async function renderSpecific(type) {
    specific.textContent = '';
    if (type === 'local') {
      specific.append(h('div', { class: 'grid2' },
        field('Shell', inp('shell', cfg.shell, { placeholder: IS_WIN ? 'Standard: PowerShell (z.B. cmd.exe, wsl.exe)' : 'Standard ($SHELL)' })),
        field('Startverzeichnis', inp('cwd', cfg.cwd, { placeholder: '~' })),
      ),
      field('Startbefehl', inp('startupCommand', cfg.startupCommand, { placeholder: 'optional, wird nach dem Start ausgeführt' })),
      IS_WIN ? null : chk('loginShell', cfg.loginShell !== false, 'Als Login-Shell starten (-l)'));
    } else if (type === 'ssh') {
      const idInput = inp('identityFile', cfg.identityFile, { placeholder: '~/.ssh/id_ed25519 (optional)' });
      specific.append(h('div', { class: 'grid3' },
        field('Host', inp('host', cfg.host, { placeholder: 'host oder IP', autofocus: true })),
        field('Port', inp('port', cfg.port || 22, { type: 'number', min: 1, max: 65535 })),
        field('Benutzer', inp('username', cfg.username, { placeholder: 'optional' }))),
      h('div', { class: 'grid2' },
        field('Passwort', inp('password', cfg.password, { type: 'password', placeholder: cfg.passwordLocked ? 'gesperrt – neu eingeben' : fpwPh('optional – wird beim Login-Prompt automatisch eingegeben'), 'data-ph': cfg.passwordLocked ? '' : 'optional – wird beim Login-Prompt automatisch eingegeben' }),
          cfg.passwordLocked ? pwLockedHint() : teamPwShared() || IS_WIN ? pwStorageHint() : pwStorageHint() + ' Für Schlüssel-Passphrasen die Schlüsselbund-Option unten nutzen.'),
        h('span')),
      h('div', { class: 'grid2' },
        field('Schlüsseldatei', h('span', { class: 'with-btn' }, idInput,
          h('button', { class: 'btn small', type: 'button', onclick: async () => { const f = await api.openFile({ defaultPath: '~/.ssh' }); if (f) idInput.value = f; } }, '…'),
          h('button', { class: 'btn small', type: 'button', title: 'Neues SSH-Schlüsselpaar erzeugen', onclick: () => sshKeygenDialog({ onCreated: (f) => { idInput.value = f; } }) }, 'Erzeugen…'))),
        field('Jump-Host (-J)', inp('jumpHost', cfg.jumpHost, { placeholder: 'user@bastion:22' }))),
      field('Port-Weiterleitungen', h('textarea', { name: 'forwardsText', rows: 2, spellcheck: 'false', placeholder: 'L 8080:localhost:80\nR 9000:localhost:9000\nD 1080' },
        (cfg.forwards || []).map(f => `${f.type} ${f.spec}`).join('\n')), 'Pro Zeile: L / R / D gefolgt von der ssh-Spezifikation'),
      h('div', { class: 'grid2' },
        field('Zusätzliche ssh-Argumente', inp('extraArgs', cfg.extraArgs, { placeholder: '-o StrictHostKeyChecking=accept-new' })),
        field('Remote-Befehl', inp('remoteCommand', cfg.remoteCommand, { placeholder: 'optional, z.B. tmux new -A -s main' }))),
      h('div', { class: 'checks' },
        IS_WIN ? null : chk('useKeychain', cfg.useKeychain !== false, 'Passphrase des Schlüssels im macOS-Schlüsselbund speichern und automatisch nutzen'),
        chk('keepAlive', cfg.keepAlive !== false, 'Keepalive (30 s)'),
        chk('forwardAgent', cfg.forwardAgent, 'Agent-Forwarding (-A)'),
        chk('compression', cfg.compression, 'Kompression (-C)'),
        chk('x11', cfg.x11, IS_WIN ? 'X11-Forwarding (-Y, z.B. VcXsrv)' : 'X11-Forwarding (-Y, XQuartz)'),
        chk('legacyAlgos', cfg.legacyAlgos, 'Alte Algorithmen erlauben (ältere Switches/Router)'),
        IS_WIN ? null : chk('shareConnection', cfg.shareConnection !== false, 'Verbindung mit Datei-Browser (SCP) teilen – keine zweite Anmeldung'),
        IS_WIN ? null : chk('scpLegacy', cfg.scpLegacy, 'Klassisches SCP-Protokoll (scp -O) für Geräte ohne SFTP-Subsystem'),
        chk('sudoAfterLogin', cfg.sudoAfterLogin, 'Nach dem Login „sudo -s“ ausführen und das gespeicherte Passwort erneut verwenden')),
      IS_WIN ? null : h('div', { class: 'kc-row' },
        h('button', { class: 'btn small', type: 'button', onclick: () => storeKeyInKeychain(idInput.value) }, 'Jetzt im Schlüsselbund hinterlegen…'),
        h('span', { class: 'hint' }, 'Fragt die Passphrase einmal ab und speichert sie (ssh-add --apple-use-keychain).')),
      h('p', { class: 'hint' }, IS_WIN ? 'Nutzt den OpenSSH-Client von Windows: %USERPROFILE%\\.ssh\\config, Schlüssel und der Dienst „OpenSSH Authentication Agent“ werden automatisch verwendet. Der Datei-Browser überträgt per SCP und fragt Passwort/Passphrase bei Bedarf selbst ab.' : 'Nutzt das System-ssh: ~/.ssh/config, Schlüssel und ssh-agent werden automatisch verwendet. Mit Schlüsselbund-Option wird die Passphrase beim ersten Verbinden gespeichert und danach nicht mehr abgefragt.'));
    } else if (type === 'telnet') {
      specific.append(h('div', { class: 'grid3' },
        field('Host', inp('host', cfg.host, { placeholder: 'host oder IP', autofocus: true })),
        field('Port', inp('port', cfg.port || 23, { type: 'number', min: 1, max: 65535 })),
        field('Enter sendet', sel('enterMode', cfg.enterMode || 'crlf', [['crlf', 'CR LF'], ['cr', 'CR NUL'], ['lf', 'LF']]))),
      h('div', { class: 'grid3' },
        field('Benutzer (Auto-Login)', inp('username', cfg.username, { placeholder: 'optional' })),
        field('Passwort (Auto-Login)', inp('password', cfg.password, { type: 'password', placeholder: fpwPh('optional'), 'data-ph': 'optional' })),
        field('Lokales Echo', sel('localEcho', cfg.localEcho ?? false, [['false', 'Aus'], ['auto', 'Automatisch'], ['true', 'Ein']])) ),
      h('div', { class: 'grid3' },
        field('Zeichensatz', sel('encoding', cfg.encoding || 'utf8', [['utf8', 'UTF-8'], ['latin1', 'ISO-8859-1']])),
        field('Terminaltyp', inp('termType', cfg.termType, { placeholder: 'XTERM-256COLOR' })),
        field('Timeout (s)', inp('connectTimeout', cfg.connectTimeout || 15, { type: 'number', min: 1 }))),
      h('div', { class: 'checks' },
        chk('autoLogin', cfg.autoLogin ?? !!(cfg.password || cfg.passwordEnc), 'Auto-Login bei „login:“/„Password:“-Prompt (wird bei Eingabe eines Passworts automatisch aktiviert)'),
        chk('rawMode', cfg.rawMode, 'Raw-TCP (keine Telnet-Verhandlung, z.B. Konsolenserver-Ports)')),
      h('p', { class: 'hint' }, cfg.passwordLocked ? pwLockedHint() : pwStorageHint()));
    } else if (type === 'serial') {
      const portSel = h('select', { name: 'path' });
      const refresh = async () => {
        portSel.textContent = '';
        const ports = await api.listSerial();
        const list = ports.filter(p => !p.path.startsWith('/dev/tty.') || !ports.some(q => q.path === p.path.replace('/dev/tty.', '/dev/cu.')));
        if (cfg.path && !list.some(p => p.path === cfg.path)) list.unshift({ path: cfg.path, manufacturer: '(nicht verbunden)' });
        if (!list.length) portSel.appendChild(h('option', { value: '' }, 'Keine seriellen Ports gefunden'));
        for (const p of list) {
          const o = h('option', { value: p.path }, p.path + (p.manufacturer ? `  –  ${p.manufacturer}` : '') + (p.serialNumber ? ` (${p.serialNumber})` : ''));
          if (p.path === cfg.path) o.selected = true;
          portSel.appendChild(o);
        }
      };
      await refresh();
      const baudInput = inp('baudRate', cfg.baudRate || 9600, { type: 'number', list: 'baud-list', min: 50 });
      // Vorgefertigte Profile (Baudrate/Datenbits/Parität/Stoppbits); „Manuell“ lässt alle Felder frei
      const profileSel = h('select', { 'data-serial-profile': '' },
        h('option', { value: '' }, 'Manuell'),
        SERIAL_PROFILES.map((p, i) => h('option', { value: String(i) }, p.label)));
      const serialField = (n) => $(`[name=${n}]`, specific);
      const matchProfile = () => {
        const v = { baudRate: Number(baudInput.value), dataBits: Number(serialField('dataBits')?.value), parity: serialField('parity')?.value, stopBits: Number(serialField('stopBits')?.value) };
        const i = SERIAL_PROFILES.findIndex(p => p.baudRate === v.baudRate && p.dataBits === v.dataBits && p.parity === v.parity && p.stopBits === v.stopBits);
        profileSel.value = i < 0 ? '' : String(i);
      };
      profileSel.addEventListener('change', () => {
        const p = SERIAL_PROFILES[Number(profileSel.value)];
        if (!profileSel.value || !p) return;
        baudInput.value = p.baudRate;
        for (const k of ['dataBits', 'parity', 'stopBits']) { const el = serialField(k); if (el) el.value = String(p[k]); }
      });
      specific.append(
        field('Schnittstelle', h('span', { class: 'with-btn' }, portSel, h('button', { class: 'btn small', type: 'button', title: 'Neu einlesen', onclick: refresh }, '↻'))),
        field('Profil', profileSel, 'Lädt typische Einstellungen; die Werte unten lassen sich weiterhin manuell ändern.'),
        h('div', { class: 'grid4' },
          field('Baudrate', h('span', { class: 'contents' }, baudInput, h('datalist', { id: 'baud-list' }, BAUD_RATES.map(b => h('option', { value: b }))))),
          field('Datenbits', sel('dataBits', cfg.dataBits || 8, [5, 6, 7, 8])),
          field('Parität', sel('parity', cfg.parity || 'none', [['none', 'Keine'], ['even', 'Gerade'], ['odd', 'Ungerade'], ['mark', 'Mark'], ['space', 'Space']])),
          field('Stoppbits', sel('stopBits', cfg.stopBits || 1, [1, 1.5, 2]))),
        h('div', { class: 'grid3' },
          field('Flusskontrolle', sel('flowControl', cfg.flowControl || 'none', [['none', 'Keine'], ['rtscts', 'Hardware (RTS/CTS)'], ['xonxoff', 'Software (XON/XOFF)']])),
          field('Enter sendet', sel('enterMode', cfg.enterMode || 'cr', [['cr', 'CR'], ['crlf', 'CR LF'], ['lf', 'LF']])),
          field('Zeichensatz', sel('encoding', cfg.encoding || 'utf8', [['utf8', 'UTF-8'], ['latin1', 'ISO-8859-1']]))),
        h('div', { class: 'checks' },
          chk('localEcho', cfg.localEcho, 'Lokales Echo'),
          chk('addCrToLf', cfg.addCrToLf, 'Empfangenes LF als CR LF darstellen'),
          chk('wakeup', cfg.wakeup !== false, 'Nach dem Öffnen Enter senden')),
        h('p', { class: 'hint' }, 'Typisch für Cisco/HP/Juniper-Konsolen: 9600 8N1 ohne Flusskontrolle. ' + (IS_WIN ? 'USB-Adapter erscheinen als COM-Port (Geräte-Manager → Anschlüsse).' : 'USB-Adapter erscheinen als /dev/cu.usbserial-* bzw. /dev/cu.usbmodem*.')));
      matchProfile();
      for (const el of [baudInput, serialField('dataBits'), serialField('parity'), serialField('stopBits')]) if (el) { el.addEventListener('input', matchProfile); el.addEventListener('change', matchProfile); }
    } else if (type === 'rdp') {
      const clients = await api.rdpClients();
      const cOpts = [['auto', 'Automatisch']].concat(clients.map(c => [c.id, c.name]));
      specific.append(h('div', { class: 'grid3' },
        field('Host', inp('host', cfg.host, { placeholder: 'host oder IP', autofocus: true })),
        field('Port', inp('port', cfg.port || 3389, { type: 'number', min: 1, max: 65535 })),
        field('Client', sel('client', cfg.client || 'auto', cOpts))),
      h('div', { class: 'grid3' },
        field('Benutzer', inp('username', cfg.username, { placeholder: 'optional' })),
        field('Domäne', inp('domain', cfg.domain, { placeholder: 'optional' })),
        field('Auflösung', sel('resolution', cfg.resolution || 'dynamic', [['dynamic', 'Dynamisch (Fenster)'], ['fullscreen', 'Vollbild'], '1280x800', '1600x1000', '1920x1080', '2560x1440']))),
      field('Passwort', inp('password', cfg.password, { type: 'password', placeholder: cfg.passwordLocked ? 'gesperrt – neu eingeben' : 'optional' }),
        cfg.passwordLocked ? pwLockedHint() : IS_WIN ? 'Wird mit dem Masterpasswort verschlüsselt gespeichert. Marvin Mode: Anmeldung ohne Abfrage im Pane. Extern: wird vor dem Start für mstsc in der Windows-Anmeldeinformationsverwaltung hinterlegt (TERMSRV/Host).'
          : 'Wird mit dem Masterpasswort verschlüsselt gespeichert und bei FreeRDP automatisch eingegeben. Die Windows App verwaltet Passwörter selbst.'),
      field('RD-Gateway', inp('gateway', cfg.gateway, { placeholder: 'optional, gateway.firma.de' })),
      h('div', { class: 'checks' },
        chk('clipboard', cfg.clipboard !== false, 'Zwischenablage teilen'),
        chk('multimon', cfg.multimon, 'Alle Monitore'),
        chk('audio', cfg.audio, 'Audio lokal wiedergeben'),
        chk('redirectDrives', cfg.redirectDrives, 'Lokale Laufwerke freigeben'),
        chk('ignoreCert', cfg.ignoreCert, 'Zertifikatswarnungen ignorieren'),
        chk('adminSession', cfg.adminSession, 'Admin-/Konsolensitzung')),
      h('p', { class: 'hint' }, clients.length
        ? 'Gefundene Clients: ' + clients.map(c => c.name).join(', ') + '. ' + (IS_WIN && S.settings.rdpMode === 'internal'
          ? 'Marvin Mode: Die RDP-Sitzung läuft im Pane, ihre Auflösung folgt der Pane-Größe.'
          : 'Die RDP-Sitzung öffnet ein eigenes Fenster; das Pane zeigt Status und Log. Einbetten: Einstellungen → RDP-Verbindung (Marvin Mode).')
        : (IS_WIN ? 'mstsc.exe nicht gefunden.' : 'Kein RDP-Client gefunden. Installiere „Windows App“ (Mac App Store) oder FreeRDP (brew install freerdp).')));
    } else if (type === 'share') {
      specific.append(h('div', { class: 'grid3' },
        field('Rechner', inp('host', cfg.host, { placeholder: 'Name oder IP des freigebenden Rechners', autofocus: true })),
        field('Port', inp('port', cfg.port || 7022, { type: 'number', min: 1, max: 65535 })),
        field('Passwort der Freigabe', inp('password', cfg.password, { type: 'password', placeholder: 'leer = beim Verbinden abfragen' }))),
      h('div', { class: 'grid2' },
        field('Name der Freigabe', inp('shareName', cfg.shareName, { placeholder: 'optional – nur nötig, wenn dort mehrere Freigaben laufen' })),
        field('Mein Anzeigename', inp('viewerName', cfg.viewerName, { placeholder: 'leer = Einstellung bzw. Benutzer@Rechner' }))),
      h('p', { class: 'hint' }, 'Verbindet sich mit einem Pane, das auf einem anderen Rechner in MacT-1000 freigegeben wurde (Pane-Menü → „Session freigeben…“). Zuerst nur lesen; Schreibrecht über die Pane-Kopfzeile anfordern.'));
    } else if (type === 'command') {
      specific.append(field('Befehl', inp('command', cfg.command, { placeholder: 'z.B. mosh user@host  oder  docker exec -it web sh', autofocus: true })));
    }
    if (['ssh', 'telnet', 'serial'].includes(type)) specific.append(bannerBlock(cfg));
    if (MACRO_PW_TYPES.includes(type)) specific.append(macroPwBlock(cfg));
  }
  typeSel.addEventListener('change', () => {
    Object.assign(cfg, readForm(specific));
    const mpb = $('[data-macro-pw]', specific); if (mpb) cfg._macroPw = mpb._macroPw; // weitere Passwörter beim Typwechsel behalten
    cfg.type = typeSel.value; delete cfg.port; renderSpecific(cfg.type);
  });
  await renderSpecific(cfg.type);
  // Telnet: Passwort eingetippt -> Auto-Login automatisch anhaken
  body.addEventListener('input', (e) => {
    if (e.target.name !== 'password' || !e.target.value) return;
    const al = $('input[name=autoLogin]', body); if (al && !al.dataset.touched) al.checked = true;
  });
  body.addEventListener('change', (e) => { if (e.target.name === 'autoLogin') e.target.dataset.touched = '1'; });

  const collect = (saving) => {
    const f = readForm(body);
    const out = { ...cfg, ...f };
    // Banner-Makro (nur SSH, Telnet, seriell); Vorgabe/manuell wird beim Speichern zum Makro (submit)
    const bc = String(f.bannerChoice || '');
    delete out.bannerPrompt; delete out.bannerAnswer; delete out.bannerChoice; delete out.banner; delete out.bannerMacroId; delete out.bannerRecord;
    if (BANNER_TYPES.includes(out.type)) {
      if (bc.startsWith('mac:')) out.bannerMacroId = bc.slice(4);
      else if (bc === 'record') out.bannerRecord = true;
      else if (bc.startsWith('preset:')) { const p = BANNER_PRESETS.find(x => x.key === bc.slice(7)); if (p) out.banner = { prompt: p.prompt, answer: p.answer, enter: true, preset: p.key }; }
      else if (bc === 'manual' && String(f.bannerPrompt || '').trim()) out.banner = { prompt: String(f.bannerPrompt).trim(), answer: String(f.bannerAnswer || ''), enter: true };
    }
    if (f.password) { delete out.passwordEnc; delete out.passwordLocked; }
    else { delete out.password; if (!out.passwordLocked || !['ssh', 'telnet', 'rdp'].includes(out.type)) { delete out.passwordEnc; delete out.passwordLocked; } }
    if (out.type === 'ssh') {
      out.forwards = String(f.forwardsText || '').split('\n').map(l => l.trim()).filter(Boolean).map(l => {
        const m = l.match(/^([LRD])\s+(.+)$/i);
        return m ? { type: m[1].toUpperCase(), spec: m[2].trim() } : { type: 'L', spec: l };
      });
      delete out.forwardsText;
    }
    if (out.type === 'telnet') out.localEcho = f.localEcho === 'true' ? true : f.localEcho === 'auto' ? 'auto' : false;
    for (const k of ['port', 'baudRate', 'dataBits', 'stopBits', 'connectTimeout']) if (out[k] !== undefined && out[k] !== '') out[k] = Number(out[k]);
    // Felder anderer Typen nicht mitschleppen
    if (!out.name) delete out.name;
    if (!out.macroId || out.type === 'rdp') delete out.macroId;
    // weitere Passwörter für Makros (werden in submit getrennt gespeichert, nie in der Session selbst)
    const mpb = $('[data-macro-pw]', body);
    delete out._macroPw;
    if (mpb && MACRO_PW_TYPES.includes(out.type)) out._macroPw = mpb._macroPw.map(x => ({ name: String(x.name || '').trim(), password: x.password || '', ...(x.locked && !x.password ? { locked: true } : {}) })).filter(x => x.name || x.password || x.locked);
    return out;
  };
  const validate = (c) => {
    if (['ssh', 'telnet', 'rdp', 'share'].includes(c.type) && !c.host) { toast('Bitte einen Host angeben'); return false; }
    if (c.type === 'serial' && !c.path) { toast('Bitte eine serielle Schnittstelle wählen'); return false; }
    if (c.type === 'command' && !c.command) { toast('Bitte einen Befehl angeben'); return false; }
    const mpe = c._macroPw ? macroPwError(c._macroPw, c.type) : null;
    if (mpe) { toast(mpe, 4000); return false; }
    return true;
  };
  // Speichern: Banner-Vorgabe bzw. manuelle Abfrage als Makro anlegen (gleiches vorhandenes wird wiederverwendet);
  // nur Verbinden: Angabe bleibt an der Verbindung (cfg.banner) und läuft als vorläufiges Makro
  const submit = async (save, connect) => {
    const c = collect(save);
    if (!validate(c)) return false;
    const mp = c._macroPw; delete c._macroPw;
    if (save && !c.id) c.id = uid('sess'); // ID schon jetzt, damit die weiteren Passwörter zugeordnet werden können
    if (save && c.banner) {
      const p = c.banner.preset && BANNER_PRESETS.find(x => x.key === c.banner.preset);
      c.bannerMacroId = await ensureBannerMacro(c.banner, bannerName(p ? p.name : sessionTitle(c)));
      delete c.banner;
    }
    onSubmit({ cfg: c, save, connect });
    if (save) {
      const next = MACRO_PW_TYPES.includes(c.type) ? (mp || []) : [];
      const prev = (S.sessionPw && S.sessionPw[c.id]) || [];
      if (JSON.stringify(next) !== JSON.stringify(prev)) await saveSessionPw(c.id, next);
    }
  };
  const buttons = [{ label: 'Abbrechen', click: () => {} }];
  if (mode === 'edit') {
    buttons.push({ label: 'Speichern', cls: 'primary', click: () => submit(true, false) });
  } else {
    buttons.push({ label: 'Speichern', click: () => submit(true, false) });
    buttons.push({ label: 'Speichern & Verbinden', click: () => submit(true, true) });
    buttons.push({ label: 'Verbinden', cls: 'primary', click: () => submit(false, true) });
  }
  openModal({ title: mode === 'edit' ? 'Session bearbeiten' : 'Neue Session', body, buttons, width: 640 });
}

/**
 * Multi-Paste: Text an mehrere Panes senden.
 * panes: [{id, title, tabTitle, checked}], onSend({text, targets, mode, delay, enter})
 */
async function multiPasteDialog({ panes, initialText, history, onSend }) {
  const ta = h('textarea', { name: 'text', rows: 9, autofocus: true, spellcheck: 'false', class: 'mono', placeholder: 'Text oder Befehle, die an alle gewählten Panes gesendet werden…' }, initialText || '');
  const list = h('div', { class: 'target-list' });
  const groups = {};
  for (const p of panes) (groups[p.tabTitle] = groups[p.tabTitle] || []).push(p);
  for (const [tab, ps] of Object.entries(groups)) {
    list.appendChild(h('div', { class: 'target-group' }, tab));
    for (const p of ps) {
      const c = h('input', { type: 'checkbox', 'data-pane': p.id });
      c.checked = p.checked;
      list.appendChild(h('label', { class: 'check target' }, c, h('span', { class: 'badge', style: { color: TYPE_META[p.type]?.color } }, TYPE_META[p.type]?.icon || ''), h('span', null, p.title)));
    }
  }
  if (!panes.length) list.appendChild(h('div', { class: 'empty' }, 'Keine aktiven Sessions.'));
  const setAll = (v, filterTab) => $$('input[data-pane]', list).forEach(c => {
    const p = panes.find(x => x.id === c.dataset.pane);
    if (!filterTab || p.current) c.checked = v; else if (filterTab) c.checked = false;
  });
  const histSel = h('select', { class: 'hist', onchange: (e) => { if (e.target.value !== '') { ta.value = history[Number(e.target.value)]; e.target.value = ''; } } },
    h('option', { value: '' }, history.length ? 'Verlauf…' : 'Kein Verlauf'),
    history.map((t, i) => h('option', { value: i }, t.replace(/\n/g, ' ⏎ ').slice(0, 80))));

  const body = h('div', { class: 'mp' },
    h('div', { class: 'mp-row' },
      h('div', { class: 'mp-text' },
        h('div', { class: 'mp-label' }, h('span', null, 'Text'), histSel),
        ta,
        h('p', { class: 'hint' }, 'Platzhalter pro Pane: {{name}}, {{host}}, {{user}}, {{n}} (laufende Nummer).')),
      h('div', { class: 'mp-targets' },
        h('div', { class: 'mp-label' }, h('span', null, 'Ziele'),
          h('span', { class: 'mini-btns' },
            h('button', { class: 'link', type: 'button', onclick: () => setAll(true) }, 'Alle'),
            h('button', { class: 'link', type: 'button', onclick: () => setAll(true, true) }, 'Tab'),
            h('button', { class: 'link', type: 'button', onclick: () => setAll(false) }, 'Keine'))),
        list)),
    h('div', { class: 'grid3 mp-opts' },
      field('Modus', sel('mode', 'block', [['block', 'Als Block einfügen'], ['lines', 'Zeilenweise senden']])),
      field('Verzögerung pro Zeile (ms)', inp('delay', 150, { type: 'number', min: 0, step: 50 })),
      h('div', { class: 'checks' }, chk('enter', true, 'Enter am Ende senden'), chk('bracketed', true, 'Bracketed Paste nutzen'))));

  openModal({ title: 'Multi-Paste', body, width: 760, buttons: [
    { label: 'Abbrechen', click: () => {} },
    { label: 'Senden', cls: 'primary', click: () => {
      const targets = $$('input[data-pane]', list).filter(c => c.checked).map(c => c.dataset.pane);
      const f = readForm(body);
      if (!f.text) { toast('Kein Text eingegeben'); return false; }
      if (!targets.length) { toast('Keine Ziele ausgewählt'); return false; }
      onSend({ text: f.text, targets, mode: f.mode, delay: Number(f.delay) || 0, enter: f.enter, bracketed: f.bracketed });
    } }
  ]});
}

function settingsDialog(settings, onSave) {
  const s = settings;
  const themeSel = themeSelect(s.theme);
  const body = h('div', { class: 'settings-form' },
    h('div', { class: 'grid2' },
      field('Sprache / Language', sel('language', s.language || 'auto', [['auto', 'Automatisch (System)'], ['de', 'Deutsch'], ['en', 'English']]))),
    h('div', { class: 'grid2' },
      field('Schriftart', inp('fontFamily', s.fontFamily)),
      field('Schriftgröße', inp('fontSize', s.fontSize, { type: 'number', min: 8, max: 32 }))),
    h('div', { class: 'grid3' },
      field('Farbschema', themeSel),
      field('Cursor', sel('cursorStyle', s.cursorStyle, [['block', 'Block'], ['bar', 'Strich'], ['underline', 'Unterstrich']])),
      field('Scrollback (Zeilen)', inp('scrollback', s.scrollback, { type: 'number', min: 100, step: 1000 }))),
    h('div', { class: 'grid2', style: { marginBottom: '10px' } },
      h('button', { class: 'btn small', type: 'button', onclick: () => { const t = S.settings.theme; themeEditor({ onSaved: () => fillThemeSelect(themeSel, S.settings.theme !== t ? S.settings.theme : themeSel.value) }); } }, 'Farbschemas bearbeiten…'),
      h('span', { class: 'hint', style: { alignSelf: 'center' } }, 'Eigene Farbschemas erstellen und ändern')),
    h('div', { class: 'grid2' },
      field('Standard-Shell', inp('defaultShell', s.defaultShell, { placeholder: IS_WIN ? 'leer = PowerShell (z.B. cmd.exe, wsl.exe)' : 'leer = $SHELL (z.B. /bin/zsh)' })),
      field('Download-Ordner (SCP)', inp('downloadDir', s.downloadDir, { placeholder: 'leer = ~/Downloads' }))),
    h('div', { class: 'grid2' },
      field('RDP-Verbindung (Marvin Mode)', sel('rdpMode', s.rdpMode || 'external', [
        ['external', 'Extern – eigenes Fenster (mstsc / Windows App)'],
        ['internal', 'Intern – im Fenster der Anwendung (mstsc)']]),
        IS_WIN ? 'Intern bettet die Remotedesktopverbindung (mstsc) direkt in das Pane ein.' : 'Intern ist nur unter Windows möglich; auf dem Mac öffnet RDP immer ein eigenes Fenster.')),
    h('div', { class: 'grid2' },
      field('Masterpasswort: Wartezeit (Sekunden)', inp('masterTimeout', s.masterTimeout ?? 30, { type: 'number', min: 1, max: 3600, step: 1 }),
        'Gilt beim Start und bei der ersten Nutzung eines gespeicherten Passworts. Ohne Eingabe geht es danach ohne gespeicherte Passwörter weiter, damit Aufrufe von außen laufen.'),
      h('button', { class: 'btn small', type: 'button', style: { alignSelf: 'center' }, onclick: () => { m.close(); runCommand('masterPassword'); } }, 'Masterpasswort…')),
    h('div', { class: 'checks' },
      chk('cursorBlink', s.cursorBlink, 'Cursor blinkt'),
      chk('copyOnSelect', s.copyOnSelect, 'Markierten Text automatisch in die Zwischenablage kopieren'),
      chk('fxSyncShell', s.fxSyncShell !== false, 'Datei-Browser (SCP) folgt dem Verzeichnis der Shell'),
      chk('rightClickPaste', s.rightClickPaste, 'Rechtsklick: Kopieren bei Markierung, sonst Einfügen'),
      IS_WIN ? null : chk('optionIsMeta', s.optionIsMeta, 'Wahltaste (⌥) als Meta-Taste (Achtung: verhindert @ | ~ { } auf deutscher Tastatur)'),
      chk('closeLocalOnExit', s.closeLocalOnExit !== false, 'Lokales Pane schließen, wenn die Shell sauber beendet wird'),
      chk('confirmCloseActive', s.confirmCloseActive !== false, 'Vor dem Schließen von Pane, Tab, Fenster oder Programm bei aktiven Verbindungen nachfragen'),
      chk('offerSavePassword', s.offerSavePassword !== false, 'Nach manueller Passwort-Anmeldung (SSH/Telnet) anbieten, das Passwort zu speichern'),
      chk('confirmMultiPaste', s.confirmMultiPaste, 'Bei mehrzeiligem Einfügen im Multi-Input-Modus nachfragen'),
      chk('restoreSessions', s.restoreSessions, 'Tabs und Split-Layout beim Start wiederherstellen'),
      IS_WIN ? null : chk('loadKeychainKeys', s.loadKeychainKeys !== false, 'Beim Start SSH-Schlüssel aus dem Schlüsselbund in den ssh-agent laden'),
      chk('updateCheck', s.updateCheck !== false, 'Beim Start und alle 6 Stunden auf GitHub nach einer neuen MacT-1000-Version suchen'),
      chk('extAllow', s.extAllow !== false, IS_WIN ? 'Aufrufe von außen erlauben (Kommandozeile, Verknüpfungen, mact1000://-Links) – Befehle nur nach Rückfrage' : 'Aufrufe von außen erlauben (Automator, Terminal-Befehl mact1000, mact1000://-Links) – Befehle nur nach Rückfrage'),
      chk('autoUpdate', s.autoUpdate !== false, IS_WIN ? 'Bei neuen Versionen nachfragen (jetzt installieren, später erinnern, überspringen) und auf Wunsch automatisch laden (SHA-256 geprüft) und installieren – portable EXE: Download im Browser' : 'Bei neuen Versionen nachfragen (jetzt installieren, später erinnern, überspringen) und auf Wunsch automatisch laden (SHA-256 geprüft) und installieren'),
      chk('fxShowHidden', s.fxShowHidden, 'Datei-Browser: versteckte Dateien (.*) anzeigen')),
    h('div', { class: 'grid2', style: { marginTop: '6px' } },
      field('Aufrufe von außen ohne Platzangabe', sel('extDistribute', s.extDistribute || '', [['', 'nicht verteilen (je ein neuer Tab)'], ['2h', 'im Layout „Aufrufe“ oben/unten verteilen'], ['2v', 'im Layout „Aufrufe“ links/rechts verteilen'], ['4', 'im Layout „Aufrufe“ auf 2×2 verteilen']]),
        'Der erste Aufruf kommt nach oben bzw. links, der nächste in den nächsten freien Platz. Sind alle belegt, öffnet sich ein neuer Tab.')),
    typeof shareSettingsSection === 'function' ? h('div', { class: 'set-group' }, h('div', { class: 'lbl share-vh' }, 'Freigaben'), shareSettingsSection(s)) : null,
    h('div', { class: 'grid2', style: { marginTop: '6px' } },
      h('button', { class: 'btn small', type: 'button', onclick: () => { m.close(); runCommand('sharedConfig'); } }, 'Netzwerk-Konfiguration (gemeinsam nutzen)…'),
      h('span', { class: 'hint', style: { alignSelf: 'center' } }, typeof SHARED !== 'undefined' && SHARED.status.enabled ? sharedStateText(SHARED.status).short.replace('Netz: ', 'Netzwerk: ') : 'Konfiguration nur lokal')),
    h('div', { class: 'grid2', style: { marginTop: '6px' } },
      h('button', { class: 'btn small', type: 'button', onclick: () => { m.close(); runCommand('exportConfig'); } }, 'Gesamte Konfiguration exportieren…'),
      h('button', { class: 'btn small', type: 'button', onclick: () => { m.close(); runCommand('importConfig'); } }, 'Konfiguration importieren…')),
    h('div', { class: 'grid2', style: { marginTop: '6px' } },
      h('button', { class: 'btn small', type: 'button', onclick: () => { m.close(); runCommand('importCsv'); } }, 'Sessions aus CSV importieren…'),
      h('button', { class: 'btn small', type: 'button', onclick: () => { m.close(); runCommand('importSessionExport'); } }, 'Sitzungsexport importieren…')),
    h('div', { class: 'grid2', style: { marginTop: '6px' } },
      h('button', { class: 'btn small', type: 'button', onclick: () => { m.close(); runCommand('importConnections'); } }, 'mRemoteNG / RDP-Dateien importieren…'),
      h('span')),
    h('div', { class: 'grid2', style: { marginTop: '6px' } },
      h('button', { class: 'btn small', type: 'button', onclick: () => { m.close(); runCommand('configVersion'); } }, 'Version und Updates prüfen…'),
      h('span', { class: 'hint', style: { alignSelf: 'center' } }, typeof VERSION !== 'undefined' && VERSION.info ? configVersionShort(VERSION.info) : '')));
  const m = openModal({ title: 'Einstellungen', body, width: 600, buttons: [
    { label: 'Abbrechen', click: () => {} },
    { label: 'Speichern', cls: 'primary', click: () => { const f = readForm(body); f.fontSize = Number(f.fontSize) || 13; f.scrollback = Number(f.scrollback) || 10000; f.masterTimeout = Math.max(1, Math.min(3600, Math.round(Number(f.masterTimeout)) || 30)); f.sharePort = Number(f.sharePort) || 7022; f.shareBind = String(f.shareBind || '').trim(); onSave(f); } }
  ]});
}

/* ---------- Gesamte Konfiguration exportieren / importieren ---------- */
function exportConfigDialog({ sessionsCount, pwCount, onExport }) {
  const inclL = chk('includePasswords', false, `Gespeicherte Passwörter mitexportieren (${pwCount} vorhanden) – verschlüsselt mit Export-Passwort`);
  const incl = inclL.querySelector('input');
  const pw1 = inp('passphrase', '', { type: 'password', placeholder: 'mind. 6 Zeichen', disabled: true });
  const pw2 = inp('passphrase2', '', { type: 'password', placeholder: 'wiederholen', disabled: true });
  const err = h('p', { class: 'hint', style: { color: 'var(--danger)', minHeight: '1em' } }, '');
  incl.addEventListener('change', () => { pw1.disabled = pw2.disabled = !incl.checked; if (incl.checked) pw1.focus(); });
  const body = h('div', { class: 'settings-form' },
    h('p', { class: 'hint' }, `Exportiert werden das komplette Adressbuch (${sessionsCount} Sessions mit Ordnern, Farben und allen Verbindungsoptionen), alle Einstellungen, das Tab-/Split-Layout, eingeklappte Ordner und der Multi-Paste-Verlauf in eine JSON-Datei.`),
    h('div', { class: 'checks' }, inclL),
    h('div', { class: 'grid2' }, field('Export-Passwort', pw1), field('Passwort wiederholen', pw2)),
    h('p', { class: 'hint' }, IS_WIN ? 'Ohne Häkchen enthält die Datei keine Passwörter.' : 'Ohne Häkchen enthält die Datei keine Passwörter. SSH-Schlüssel-Passphrasen im macOS-Schlüsselbund werden nicht exportiert (dort einfach erneut hinterlegen).'),
    err);
  openModal({ title: 'Gesamte Konfiguration exportieren', body, width: 600, buttons: [
    { label: 'Abbrechen', click: () => {} },
    { label: 'Exportieren…', cls: 'primary', click: async () => {
      err.textContent = '';
      if (incl.checked) {
        if (pw1.value.length < 6) { err.textContent = 'Export-Passwort muss mindestens 6 Zeichen haben.'; pw1.focus(); return false; }
        if (pw1.value !== pw2.value) { err.textContent = 'Die Passwörter stimmen nicht überein.'; pw2.focus(); return false; }
      }
      try { await onExport({ includePasswords: incl.checked, passphrase: incl.checked ? pw1.value : '' }); }
      catch (e) { err.textContent = String(e.message || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, ''); return false; }
    } }
  ]});
}

function importConfigDialog(info, onApply) {
  const fmt = (d) => { try { return new Date(d).toLocaleString(LOC()); } catch (_) { return d; } };
  const mode = sel('mode', 'merge', [['merge', 'Zusammenführen (gleiche Sessions aktualisieren, neue hinzufügen)'], ['replace', 'Ersetzen (vorhandenes Adressbuch wird überschrieben)']]);
  const cSess = chk('sessions', true, `Adressbuch übernehmen (${info.sessions} Sessions, ${info.folders} Ordner)`);
  const cSet = info.hasSettings ? chk('settings', true, 'Einstellungen übernehmen') : null;
  const cUi = info.kind === 'config' ? chk('ui', true, 'Layout, Ordnerzustand und Multi-Paste-Verlauf übernehmen' + (info.hasLayout ? ' (Layout wird beim nächsten Start geöffnet)' : '')) : null;
  const pw = info.hasSecrets ? inp('passphrase', '', { type: 'password', placeholder: `Export-Passwort für ${info.secretsCount} Passwörter (leer = ohne Passwörter importieren)` }) : null;
  const err = h('p', { class: 'hint', style: { color: 'var(--danger)', minHeight: '1em' } }, '');
  const body = h('div', { class: 'settings-form' },
    h('p', { class: 'hint' }, `Datei: ${info.file}` + (info.kind === 'legacy' ? ' (älteres Sessions-Format)' : ` · exportiert ${fmt(info.exportedAt)}${info.appVersion ? ' mit Version ' + info.appVersion : ''}`)),
    info.newer ? h('p', { class: 'ver-warn' }, `Achtung: Die Datei stammt von MacT-1000 ${info.appVersion}, hier läuft ${info.appCurrent}. Einstellungen, die diese Version nicht kennt, werden übernommen, aber nicht angezeigt oder genutzt. Besser zuerst MacT-1000 aktualisieren.`) : null,
    field('Adressbuch', mode),
    h('div', { class: 'checks' }, cSess, cSet, cUi),
    pw ? field('Passwörter entschlüsseln', pw) : null,
    err);
  openModal({ title: 'Konfiguration importieren', body, width: 620, buttons: [
    { label: 'Abbrechen', click: () => {} },
    { label: 'Importieren', cls: 'primary', click: async () => {
      const f = readForm(body);
      if (f.mode === 'replace' && f.sessions && !(await confirmDialog('Adressbuch ersetzen', 'Alle vorhandenen Sessions werden durch die importierten ersetzt. Fortfahren?', 'Ersetzen'))) return false;
      try { await onApply({ mode: f.mode, sessions: !!f.sessions, settings: !!f.settings, ui: !!f.ui, passphrase: f.passphrase || '' }); }
      catch (e) { err.textContent = String(e.message || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, ''); return false; }
    } }
  ]});
}
