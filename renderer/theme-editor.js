'use strict';
/* global S, h, $, $$, uid, tx, clone, toast, openModal, confirmDialog, field, inp, sel, saveSettings,
   THEMES, BUILTIN_THEMES, THEME_ANSI, THEME_COLORS, themeBright, normColor, colorContrast, themeIsLight, cleanThemes */
/* Editor für eigene Farbschemas. Eingebaute Schemas dienen als Vorlage und bleiben unverändert.
 * Gespeichert in den Einstellungen (customThemes) → Teil des Konfig-Exports und der geteilten allgemeinen Einstellungen. */

const THEME_BASE_LABELS = { background: 'Hintergrund', foreground: 'Text', cursor: 'Cursor', cursorAccent: 'Zeichen unter dem Cursor', selectionBackground: 'Markierung' };
const THEME_ANSI_LABELS = { black: 'Schwarz', red: 'Rot', green: 'Grün', yellow: 'Gelb', blue: 'Blau', magenta: 'Magenta', cyan: 'Cyan', white: 'Weiß' };

/** Auswahlliste der Farbschemas (Einstellungen); eigene Namen werden nicht übersetzt */
function themeSelect(value) {
  const s = h('select', { name: 'theme' });
  fillThemeSelect(s, value);
  return s;
}
function fillThemeSelect(s, value) {
  s.textContent = '';
  for (const [id, t] of Object.entries(THEMES)) s.appendChild(h('option', { value: id, 'data-nt': !BUILTIN_THEMES.includes(id) }, t.name));
  s.value = THEMES[value] ? value : 'standard';
}

function themePreview() {
  const c = (name, text) => h('span', { style: { color: `var(--tp-${name})` } }, text);
  const bar = (names) => h('div', { class: 'tp-bar' }, names.map(n => h('i', { style: { background: `var(--tp-${n})` } })));
  const prompt = () => [c('brightGreen', 'admin@core-sw1'), ':', c('brightBlue', '~/config'), '$ '];
  return h('div', { class: 'theme-preview', 'data-nt': true, 'aria-hidden': 'true' },
    h('div', null, prompt(), 'ls -l'),
    h('div', null, 'drwxr-xr-x  ', c('blue', 'backup'), '   ', c('cyan', 'latest'), ' -> ', c('green', 'deploy.sh'), '   ', c('magenta', 'logo.png')),
    h('div', null, prompt(), 'tail -3 syslog'),
    h('div', null, c('brightBlack', '12:04:11 '), c('green', 'OK'), '    link up Gi1/0/1'),
    h('div', null, c('brightBlack', '12:04:15 '), c('yellow', 'WARN'), '  ', h('span', { class: 'tp-sel' }, 'temperature 61 C')),
    h('div', null, c('brightBlack', '12:04:19 '), c('red', 'ERROR'), ' ', c('brightRed', 'link down Gi1/0/24')),
    h('div', null, prompt(), h('span', { class: 'tp-cur' }, 'e'), 'xit'),
    bar(THEME_ANSI), bar(THEME_ANSI.map(themeBright)));
}

/** Farbschemas verwalten und bearbeiten. onSaved läuft nach dem Speichern (Einstellungsdialog aktualisiert seine Auswahl). */
function themeEditor({ onSaved } = {}) {
  if ($('.theme-editor')) return;
  const before = cleanThemes(S.settings.customThemes);
  const list = clone(before);
  let selId = THEMES[S.settings.theme] ? S.settings.theme : 'standard';
  const own = () => list.find(t => t.id === selId);
  const current = () => own() || THEMES[selId];
  const dirty = () => JSON.stringify(list) !== JSON.stringify(before);

  const listEl = h('div', { class: 'theme-list', role: 'listbox', 'aria-label': 'Farbschemas' });
  const preview = themePreview();
  const nameIn = inp('themeName', '', { maxlength: 60 });
  const uiSel = sel('themeUi', 'auto', [['auto', 'Automatisch (nach Hintergrund)'], ['dark', 'Dunkel'], ['light', 'Hell']]);
  const note = h('p', { class: 'hint theme-note' });
  const err = h('p', { class: 'hint theme-err', role: 'alert' });
  const delBtn = h('button', { class: 'btn small danger', type: 'button', onclick: () => remove() }, 'Löschen');
  const rows = new Map(); // Farbe → { pick, hex }

  function colorCell(key, label) {
    const pick = h('input', { type: 'color', 'aria-label': label });
    const hex = inp('c_' + key, '', { class: 'mono', maxlength: 7, 'aria-label': label });
    const set = (v) => { const t = own(); if (!t) return; t[key] = v; pick.value = v; paint(); };
    pick.addEventListener('input', () => { hex.value = pick.value; hex.classList.remove('bad'); set(pick.value); });
    hex.addEventListener('input', () => { const v = normColor(hex.value); hex.classList.toggle('bad', !v); if (v) set(v); else checkErr(); });
    hex.addEventListener('change', () => { const v = normColor(hex.value); if (v) hex.value = v; });
    rows.set(key, { pick, hex });
    return h('div', { class: 'theme-color' }, pick, hex);
  }
  const checkErr = () => { err.textContent = $$('.theme-colors .bad').length ? 'Bitte Farben als Hexwert angeben, z. B. #1d1f21.' : ''; };

  /** Vorschau, Kontrasthinweis und Listeneintrag nachführen */
  function paint() {
    const t = current();
    for (const k of THEME_COLORS) preview.style.setProperty('--tp-' + k, t[k]);
    checkErr();
    note.textContent = !own() ? 'Eingebaute Schemas lassen sich nicht ändern. „Neues Schema“ legt eine Kopie zum Bearbeiten an.'
      : colorContrast(t.background, t.foreground) < 3 ? 'Text und Hintergrund sind sich sehr ähnlich, der Text ist schwer lesbar.' : '';
    const item = $(`[data-theme-id="${selId}"]`, listEl);
    if (item) { $('.m-name', item).textContent = t.name || '–'; $('.theme-chip', item).replaceWith(chip(t)); }
  }
  const chip = (t) => h('span', { class: 'theme-chip', style: { background: t.background } }, ['foreground', 'red', 'green', 'blue'].map(k => h('i', { style: { background: t[k] } })));

  function renderList() {
    listEl.textContent = '';
    const add = (id, t, custom) => listEl.appendChild(h('button', { type: 'button', role: 'option', class: 'theme-item' + (id === selId ? ' selected' : ''), 'aria-selected': String(id === selId), 'data-theme-id': id, onclick: () => select(id) },
      chip(t), h('span', custom ? { class: 'm-name' } : { class: 'm-name builtin' }, t.name || '–')));
    listEl.appendChild(h('div', { class: 'theme-group' }, 'Eigene'));
    if (!list.length) listEl.appendChild(h('div', { class: 'hint theme-none' }, 'Noch keine eigenen Farbschemas.'));
    for (const t of list) add(t.id, t, true);
    listEl.appendChild(h('div', { class: 'theme-group' }, 'Eingebaut'));
    for (const id of BUILTIN_THEMES) add(id, { ...THEMES[id], name: tx(THEMES[id].name) }, false);
  }
  function select(id) {
    selId = id;
    const t = current(), ro = !own();
    renderList();
    nameIn.value = ro ? tx(t.name) : t.name;
    uiSel.value = ro ? (themeIsLight(t) ? 'light' : 'dark') : t.ui;
    for (const [k, r] of rows) { r.pick.value = r.hex.value = t[k]; r.hex.classList.remove('bad'); }
    for (const el of [nameIn, uiSel, delBtn, ...[...rows.values()].flatMap(r => [r.pick, r.hex])]) el.disabled = ro;
    paint();
  }
  function create() {
    const src = current(), base = own() ? src.name : tx(src.name);
    const names = new Set(list.map(t => t.name));
    let name = `${base} (${tx('Kopie')})`;
    for (let i = 2; names.has(name); i++) name = `${base} (${tx('Kopie')} ${i})`;
    const [t] = cleanThemes([{ ...src, id: uid('custom-'), name }]);
    list.push(t);
    select(t.id);
    nameIn.focus(); nameIn.select();
  }
  function remove() {
    const i = list.findIndex(t => t.id === selId);
    if (i < 0) return;
    list.splice(i, 1);
    select((list[i] || list[i - 1] || { id: 'standard' }).id);
  }
  nameIn.addEventListener('input', () => { const t = own(); if (t) { t.name = nameIn.value; paint(); } });
  uiSel.addEventListener('change', () => { const t = own(); if (t) t.ui = uiSel.value; });

  async function save(use) {
    if ($$('.theme-colors .bad').length) { checkErr(); return false; }
    const unnamed = list.find(t => !t.name.trim());
    if (unnamed) { select(unnamed.id); err.textContent = 'Bitte einen Namen eingeben.'; nameIn.focus(); return false; }
    // nur die eigenen Änderungen auf den aktuellen Stand übernehmen (andere Rechner können inzwischen Schemas ergänzt haben)
    const old = new Map(before.map(t => [t.id, JSON.stringify(t)]));
    const mine = new Map(cleanThemes(list).map(t => [t.id, t]));
    const next = [];
    for (const t of cleanThemes(S.settings.customThemes)) {
      const m = mine.get(t.id);
      if (!m && old.has(t.id)) continue; // hier gelöscht
      next.push(m && JSON.stringify(m) !== old.get(t.id) ? m : t);
    }
    const have = new Set(next.map(t => t.id));
    for (const [id, t] of mine) if (!have.has(id) && JSON.stringify(t) !== old.get(id)) next.push(t);
    const patch = { customThemes: next };
    const known = (id) => BUILTIN_THEMES.includes(id) || next.some(t => t.id === id);
    if (use && known(selId)) patch.theme = selId;
    else if (!known(S.settings.theme)) patch.theme = 'standard'; // verwendetes Schema gelöscht
    await saveSettings(patch);
    toast('Farbschemas gespeichert');
    if (onSaved) onSaved();
  }
  const mayClose = async () => !dirty() || confirmDialog('Änderungen verwerfen?', 'Die Änderungen an den Farbschemas sind noch nicht gespeichert.', 'Verwerfen');

  const base = Object.entries(THEME_BASE_LABELS).map(([k, l]) => h('div', { class: 'theme-row' }, h('span', null, l), colorCell(k, l)));
  const ansi = THEME_ANSI.map(k => h('div', { class: 'theme-row ansi' }, h('span', null, THEME_ANSI_LABELS[k]), colorCell(k, THEME_ANSI_LABELS[k]), colorCell(themeBright(k), THEME_ANSI_LABELS[k] + ' (hell)')));
  const body = h('div', { class: 'theme-editor' },
    h('div', { class: 'theme-side' }, listEl,
      h('div', { class: 'theme-side-btns' }, h('button', { class: 'btn small', type: 'button', title: 'Beginnt als Kopie des ausgewählten Schemas', onclick: create }, 'Neues Schema'), delBtn)),
    h('div', { class: 'theme-main' },
      preview, note,
      h('div', { class: 'grid2' }, field('Name', nameIn), field('Oberfläche', uiSel)),
      h('div', { class: 'theme-colors' },
        h('div', null, h('div', { class: 'theme-row head' }, h('span', null, 'Grundfarben')), base),
        h('div', null, h('div', { class: 'theme-row ansi head' }, h('span', null, 'Terminalfarben'), h('span', null, 'normal'), h('span', null, 'hell')), ansi)),
      err));
  openModal({ title: 'Farbschemas', body, width: 900, beforeClose: mayClose, buttons: [
    { label: 'Abbrechen', click: mayClose },
    { label: 'Speichern', click: () => save(false) },
    { label: 'Speichern und verwenden', cls: 'primary', click: () => save(true) }
  ] });
  select(selId);
}
