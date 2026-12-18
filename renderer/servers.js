'use strict';
/* global S, h, $, toast, api, saveSettings, setSideTab, fmtSize */
/**
 * Seitenleisten-Tab „Server“: TFTP, FTP, HTTP, SFTP/SCP, DHCP, Syslog und NTP.
 * Jeder Server hat eine aufklappbare Karte mit Einstellungen und Start/Stopp;
 * darunter ein gemeinsames Protokoll aller Übertragungen.
 */
const SRV_DEF = [
  { kind: 'tftp', name: 'TFTP', port: 69, auth: false, del: false, hint: 'Für Switches, Router, Telefone und PXE: Konfigurationen und Firmware sichern/einspielen.' },
  { kind: 'ftp', name: 'FTP', port: 21, auth: true, del: true, anon: true, hint: 'Klassisches FTP (aktiv und passiv). Achtung: Passwörter werden unverschlüsselt übertragen.' },
  { kind: 'http', name: 'HTTP', port: 8080, auth: true, del: true, optAuth: true, listing: true, hint: 'Dateien per Browser, curl oder wget abholen; Hochladen per PUT/POST oder im Browser.' },
  { kind: 'ssh', name: 'SFTP/SCP', port: 2222, auth: true, del: true, keys: true, hint: 'Verschlüsselt über SSH: SFTP und klassisches SCP (auch für Netzwerkgeräte). Kein Shell-Zugang.' },
  { kind: 'dhcp', name: 'DHCP', port: 67, noDir: true, noRights: true, ifaceOnly: true,
    hint: 'Vergibt IP-Adressen an Geräte im gewählten Netz (Labor, Erstinbetriebnahme, Zero-Touch). Achtung: nicht in Netzen mit vorhandenem DHCP-Server starten.',
    fields: [
      { f: 'poolStart', label: 'Bereich von', ph: '192.168.1.100' }, { f: 'poolEnd', label: 'bis', ph: '192.168.1.199' },
      { f: 'mask', label: 'Subnetzmaske', ph: '255.255.255.0' }, { f: 'router', label: 'Gateway (optional)', ph: '192.168.1.1' },
      { f: 'dns', label: 'DNS-Server (optional)', ph: '192.168.1.1, 9.9.9.9' }, { f: 'domain', label: 'Domäne (optional)', ph: 'lab.local' },
      { f: 'leaseTime', label: 'Lease-Dauer (s)', ph: '3600', type: 'number' }, { f: 'tftpServer', label: 'TFTP-Server (Opt. 66)', ph: 'optional' },
      { f: 'bootFile', label: 'Bootdatei (Opt. 67)', ph: 'optional, z. B. pxelinux.0', wide: true }
    ] },
  { kind: 'syslog', name: 'Syslog', port: 514, noRights: true, dirLabel: 'Verzeichnis für Protokolldateien',
    hint: 'Empfängt Syslog-Meldungen von Switches, Routern, Firewalls und Servern und schreibt sie in syslog.log im gewählten Verzeichnis.',
    fields: [{ f: 'perHost', label: 'Eigene Datei je Absender (<IP>.log)', type: 'check' }, { f: 'tcp', label: 'Zusätzlich TCP annehmen', type: 'check' }] },
  { kind: 'ntp', name: 'NTP', port: 123, noDir: true, noRights: true,
    hint: 'Stellt die Uhrzeit dieses Rechners per NTP/SNTP bereit – für Geräte in Netzen ohne Internetzugang.',
    fields: [{ f: 'stratum', label: 'Stratum', ph: '3', type: 'number' }] }
];
const SRV = { st: {}, cfg: {}, open: 'tftp', built: false, log: new Map() };
// Protokolleinträge ohne Datei/Fortschritt (Syslog-Meldung, NTP-Anfrage, DHCP-Vergabe)
const SRV_EVENT_KINDS = new Set(['msg', 'ntp', 'lease']);

function srvDhcpInfo(info, st) {
  const x = st.extra || {};
  info.append(h('div', null, 'Vergibt ', h('b', null, `${x.poolStart} – ${x.poolEnd}`), ` über ${st.host}`),
    h('div', null, [x.mask && 'Maske ' + x.mask, x.router && 'Gateway ' + x.router, x.dns && 'DNS ' + x.dns, x.tftpServer && 'TFTP ' + x.tftpServer].filter(Boolean).join(' · ')));
  const leases = st.leases || [];
  info.append(h('div', { style: { marginTop: '4px' } }, leases.length ? `Vergebene Adressen (${leases.length}):` : 'Noch keine Adressen vergeben.'));
  for (const l of leases.slice(0, 50)) {
    info.append(h('div', { class: 'tftp-ex', title: `Läuft ab: ${new Date(l.expires).toLocaleTimeString(LOC())} – klicken kopiert die IP`, onclick: () => { api.writeClipboard(l.ip); toast('IP kopiert'); } },
      `${l.ip}  ${l.mac}${l.host ? '  ' + l.host : ''}`));
  }
}
const srvErr = (e) => String((e && e.message) || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
const sid = (k, f) => `#srv-${k}-${f}`;

function srvBuild() {
  const root = $('#side-servers');
  root.innerHTML = '';
  const cards = h('div', { class: 'srv-cards' });
  for (const d of SRV_DEF) cards.append(srvCard(d));
  root.append(
    h('div', { class: 'tftp-head' }, h('span', { class: 'tftp-title' }, 'Server'), h('span', { id: 'srv-summary', class: 'tftp-state' }, 'alle gestoppt')),
    cards,
    h('div', { class: 'fx-jobs-head' }, h('span', { style: { flex: '1' } }, 'Übertragungen'),
      h('button', { class: 'p-btn', title: 'Abgeschlossene entfernen', onclick: srvClearLog }, 'Leeren')),
    h('div', { id: 'srv-log', class: 'tftp-log' }),
    h('div', { class: 'side-foot' }, h('span', { id: 'srv-count' }, '')));
  SRV.built = true;
}

function srvCard(d) {
  const k = d.kind, c = SRV.cfg[k] || {};
  const inp = (f, attrs) => h('input', { id: `srv-${k}-${f}`, class: 'tftp-in', spellcheck: 'false', ...attrs });
  const chk = (f, label, val) => { const i = h('input', { type: 'checkbox', id: `srv-${k}-${f}` }); i.checked = !!val; return h('label', { class: 'tftp-chk' }, i, ' ' + label); };
  const dirIn = d.noDir ? null : inp('dir', { type: 'text', placeholder: 'Verzeichnis wählen…', value: c.root || '' });
  const form = h('div', { class: 'tftp-form' },
    d.noDir ? null : h('label', { class: 'tftp-lbl' }, d.dirLabel || 'Verzeichnis'),
    d.noDir ? null : h('div', { class: 'tftp-row' }, dirIn,
      h('button', { class: 'p-btn', id: `srv-${k}-pick`, title: 'Verzeichnis wählen', onclick: async () => { const p = await api.srv.pickDir(dirIn.value); if (p) dirIn.value = p; } }, 'Wählen…')),
    h('div', { class: 'tftp-row' },
      h('div', { class: 'tftp-col', style: { flex: '0 0 74px' } }, h('label', { class: 'tftp-lbl' }, 'Port'), inp('port', { type: 'number', min: '1', max: '65535', value: String(c.port || d.port) })),
      h('div', { class: 'tftp-col', style: { flex: '1' } }, h('label', { class: 'tftp-lbl' }, d.ifaceOnly ? 'Netzwerkadresse dieses Rechners' : 'Adresse'), h('select', { id: `srv-${k}-host`, class: 'tftp-in' }))));
  if (d.fields) form.append(...srvExtraFields(d, c.extra || {}));
  if (d.auth) {
    form.append(h('div', { class: 'tftp-row' },
      h('div', { class: 'tftp-col', style: { flex: '1' } }, h('label', { class: 'tftp-lbl' }, d.optAuth ? 'Benutzer (leer = ohne Anmeldung)' : 'Benutzer'), inp('user', { type: 'text', autocomplete: 'off', value: c.user || '' })),
      h('div', { class: 'tftp-col', style: { flex: '1' } }, h('label', { class: 'tftp-lbl' }, 'Passwort'), inp('pass', { type: 'password', autocomplete: 'new-password', placeholder: c.hasPassword ? 'gespeichert' : '' }))));
  }
  if (d.anon) form.append(chk('anon', 'Anonym erlauben (nur Lesen)', c.anonymous));
  if (d.keys) {
    form.append(h('label', { class: 'tftp-lbl' }, 'Öffentliche Schlüssel (optional, authorized_keys-Format)'),
      h('textarea', { id: `srv-${k}-keys`, class: 'tftp-in srv-keys', spellcheck: 'false', rows: '2', placeholder: 'ssh-ed25519 AAAA… benutzer@rechner' }, c.authorizedKeys || ''));
  }
  if (d.listing) form.append(chk('list', 'Verzeichnisliste anzeigen', c.listing !== false));
  if (!d.noRights) {
    form.append(chk('write', d.kind === 'tftp' ? 'Hochladen erlauben' : 'Hochladen und Ordner anlegen', c.allowWrite),
      chk('over', 'Vorhandene überschreiben', c.overwrite));
  }
  if (d.del) form.append(chk('del', 'Löschen und Umbenennen', c.allowDelete));
  form.append(h('div', { class: 'tftp-row', style: { marginTop: '6px' } },
    h('button', { id: `srv-${k}-toggle`, class: 'btn primary small', style: { flex: '1' }, onclick: () => srvToggle(k) }, 'Starten'),
    d.noDir ? null : h('button', { class: 'btn small', title: 'Verzeichnis im Finder öffnen', onclick: () => { const p = (SRV.st[k] && SRV.st[k].root) || dirIn.value; if (p) api.srv.reveal(p); } }, IS_WIN ? 'Im Explorer' : 'Im Finder')));
  const card = h('div', { class: 'srv-card', id: `srv-${k}-card` },
    h('div', { class: 'srv-card-head', onclick: (e) => { if (e.target.closest('button')) return; SRV.open = SRV.open === k ? '' : k; renderServers(); } },
      h('span', { class: 'srv-caret' }, '▸'),
      h('span', { class: 'srv-name' }, d.name),
      h('span', { class: 'srv-port', id: `srv-${k}-portlbl` }, ''),
      h('span', { id: `srv-${k}-state`, class: 'tftp-state' }, 'gestoppt'),
      h('button', { class: 'p-btn srv-quick', id: `srv-${k}-quick`, title: 'Starten/Stoppen', onclick: () => srvToggle(k) }, 'Start')),
    h('div', { class: 'srv-body', id: `srv-${k}-body` }, form, h('div', { id: `srv-${k}-info`, class: 'tftp-info' })));
  const wr = card.querySelector(sid(k, 'write'));
  if (wr) wr.addEventListener('change', () => renderServers());
  card.querySelector(sid(k, 'port')).addEventListener('input', () => renderServers());
  if (k === 'dhcp') card.querySelector(sid(k, 'host')).addEventListener('change', () => dhcpSuggest(true));
  return card;
}

/* Zusatzfelder (DHCP, Syslog, NTP): id srv-<k>-x-<feld>, Werte landen in o.extra */
function srvExtraFields(d, ex) {
  const out = [];
  let row = null;
  for (const fd of d.fields) {
    const id = `srv-${d.kind}-x-${fd.f}`;
    if (fd.type === 'check') {
      const i = h('input', { type: 'checkbox', id, 'data-xf': fd.f }); i.checked = !!ex[fd.f];
      out.push(h('label', { class: 'tftp-chk' }, i, ' ' + fd.label));
      row = null;
      continue;
    }
    const col = h('div', { class: 'tftp-col', style: { flex: '1' } }, h('label', { class: 'tftp-lbl' }, fd.label),
      h('input', { id, class: 'tftp-in', 'data-xf': fd.f, type: fd.type === 'number' ? 'number' : 'text', spellcheck: 'false', placeholder: fd.ph || '', value: ex[fd.f] !== undefined && ex[fd.f] !== null ? String(ex[fd.f]) : '' }));
    if (fd.wide || !row) { row = h('div', { class: 'tftp-row' }, col); out.push(row); if (fd.wide) row = null; }
    else { row.append(col); row = null; }
  }
  return out;
}
function srvExtraValues(d) {
  const o = {};
  for (const fd of d.fields || []) {
    const el = $(`#srv-${d.kind}-x-${fd.f}`);
    if (!el) continue;
    o[fd.f] = fd.type === 'check' ? el.checked : fd.type === 'number' ? (el.value === '' ? '' : Number(el.value)) : el.value.trim();
  }
  return o;
}

/* DHCP: Adressbereich und Maske aus der gewählten Netzwerkadresse vorschlagen */
function dhcpSuggest(force) {
  const st = SRV.st.dhcp || {};
  if (st.running) return;
  const ip = ($(sid('dhcp', 'host')) || {}).value;
  const a = (st.addresses || []).find(x => x.address === ip);
  if (!a) return;
  const n = (s) => s.split('.').reduce((x, y) => x * 256 + Number(y), 0);
  const ipS = (v) => [Math.floor(v / 16777216) % 256, Math.floor(v / 65536) % 256, Math.floor(v / 256) % 256, v % 256].join('.');
  const mask = a.netmask || '255.255.255.0';
  const m = n(mask), addr = n(ip);
  const size = 4294967296 - m;
  const net = addr - (addr % size);
  if (size < 8) return;
  const start = size >= 256 ? net + 100 : net + Math.floor(size / 2);
  const end = Math.min(net + size - 2, start + 99);
  const set = (f, v) => { const el = $(`#srv-dhcp-x-${f}`); if (el && (force || !el.value)) el.value = v; };
  set('poolStart', ipS(start)); set('poolEnd', ipS(end)); set('mask', mask);
}

function srvHostOptions(k, sel, current) {
  const st = SRV.st[k] || {};
  const ifaceOnly = (SRV_DEF.find(x => x.kind === k) || {}).ifaceOnly;
  const addrs = (st.addresses || []).map(a => ({ v: a.address, t: `${a.address} (${a.ifname})` }));
  const list = ifaceOnly ? addrs : [{ v: '0.0.0.0', t: 'Alle Netzwerke (0.0.0.0)' }, ...addrs, { v: '127.0.0.1', t: IS_WIN ? 'Nur dieser PC (127.0.0.1)' : 'Nur dieser Mac (127.0.0.1)' }];
  if (ifaceOnly && (!current || current === '0.0.0.0')) current = addrs.length ? addrs[0].v : '';
  if (ifaceOnly && !list.length) list.push({ v: '', t: 'Keine Netzwerkadresse gefunden' });
  if (current && !list.some(o => o.v === current)) list.push({ v: current, t: current + ' (nicht vorhanden)' });
  const key = list.map(o => o.v).join('|');
  if (sel.dataset.key === key && sel.value === current) return;
  sel.innerHTML = '';
  for (const o of list) sel.append(h('option', { value: o.v }, o.t));
  sel.value = current || (ifaceOnly ? '' : '0.0.0.0');
  sel.dataset.key = key;
}

function srvFormValues(k) {
  const d = SRV_DEF.find(x => x.kind === k);
  const v = (f) => { const el = $(sid(k, f)); return el ? el.value : ''; };
  const c = (f) => { const el = $(sid(k, f)); return !!(el && el.checked); };
  const o = { root: v('dir').trim(), port: parseInt(v('port'), 10), host: v('host') || (d.ifaceOnly ? '' : '0.0.0.0'), allowWrite: c('write'), overwrite: c('write') && c('over'), allowDelete: c('del') };
  if (d.fields) o.extra = srvExtraValues(d);
  if (d.auth) { o.user = v('user').trim(); o.password = v('pass'); }
  if (d.anon) o.anonymous = c('anon');
  if (d.listing) o.listing = c('list');
  if (d.keys) o.authorizedKeys = v('keys');
  return o;
}

/**
 * Vor dem Start des DHCP-Servers dreimal nachfragen – ein falscher DHCP-Server kann ein ganzes Netz stören.
 * OK und Abbrechen tauschen bei jeder Frage zufällig die Seite, damit niemand blind durchklickt.
 */
const DHCP_CONFIRM_TEXTS = [
  (o) => `DHCP-Server über ${o.host} starten? Er vergibt Adressen von ${o.extra.poolStart || '?'} bis ${o.extra.poolEnd || '?'}.`,
  () => 'Läuft in diesem Netz bereits ein anderer DHCP-Server (Router, Firewall, Windows-Server)? Dann bitte abbrechen – zwei DHCP-Server stören alle Geräte im Netz.',
  () => 'Letzte Bestätigung: DHCP-Server jetzt wirklich starten?'
];
function dhcpConfirmStep(text, step) {
  return new Promise((resolve) => {
    let ok = false;
    const okBtn = { label: 'OK', cls: 'primary', click: () => { ok = true; } };
    const cancelBtn = { label: 'Abbrechen', click: () => {} };
    openModal({
      title: tx(`DHCP-Server starten (${step}/3)`), width: 440,
      body: h('p', { class: 'confirm-text', 'data-dhcp-confirm': String(step) }, text),
      buttons: Math.random() < 0.5 ? [okBtn, cancelBtn] : [cancelBtn, okBtn],
      onClose: () => resolve(ok)
    });
  });
}
async function dhcpConfirm(o) {
  for (let i = 0; i < DHCP_CONFIRM_TEXTS.length; i++) {
    if (!(await dhcpConfirmStep(DHCP_CONFIRM_TEXTS[i](o), i + 1))) { toast('DHCP-Server nicht gestartet'); return false; }
  }
  return true;
}

async function srvToggle(k) {
  const d = SRV_DEF.find(x => x.kind === k);
  const btns = [$(sid(k, 'toggle')), $(sid(k, 'quick'))];
  btns.forEach(b => { b.disabled = true; });
  try {
    if (SRV.st[k] && SRV.st[k].running) { srvApply(k, await api.srv.stop(k)); toast(`${d.name}-Server gestoppt`); return; }
    const o = srvFormValues(k);
    if (!o.root && !d.noDir) { SRV.open = k; renderServers(); toast('Bitte zuerst ein Verzeichnis wählen'); return; }
    if (d.ifaceOnly && !o.host) { SRV.open = k; renderServers(); toast('Bitte die Netzwerkadresse wählen'); return; }
    if (!(o.port >= 1 && o.port <= 65535)) { SRV.open = k; renderServers(); toast('Ungültiger Port'); return; }
    if (d.auth && o.user && !o.password && !(SRV.cfg[k] && SRV.cfg[k].hasPassword && SRV.cfg[k].user === o.user) && !(k === 'ssh' && o.authorizedKeys.trim())) {
      SRV.open = k; renderServers(); toast('Bitte ein Passwort angeben'); $(sid(k, 'pass')).focus(); return;
    }
    if (k === 'dhcp' && !(await dhcpConfirm(o))) return;
    const st = await api.srv.start(k, o);
    const { password, ...cfg } = o;
    SRV.cfg[k] = { ...(SRV.cfg[k] || {}), ...cfg, hasPassword: !!(password || (SRV.cfg[k] && SRV.cfg[k].hasPassword && SRV.cfg[k].user === o.user)) };
    if ($(sid(k, 'pass'))) { $(sid(k, 'pass')).value = ''; $(sid(k, 'pass')).placeholder = SRV.cfg[k].hasPassword ? 'gespeichert' : ''; }
    srvApply(k, st);
    toast(`${d.name}-Server läuft auf Port ${st.port}`);
  } catch (e) {
    toast(`${d.name}: ${srvErr(e)}`, 6000);
  } finally { btns.forEach(b => { b.disabled = false; }); }
}

function srvApply(k, st) {
  if (!st) return;
  const prev = SRV.st[k] || {};
  SRV.st[k] = { ...prev, ...st };
  if (Array.isArray(st.log)) {
    for (const [id, i] of [...SRV.log]) if (i.srv === k) SRV.log.delete(id);
    for (const i of st.log) SRV.log.set(i.id, { ...i, srv: k });
    SRV.log = new Map([...SRV.log].sort((a, b) => b[1].started - a[1].started));
  }
  if (prev.running && !st.running && st.error) toast(`${(SRV_DEF.find(x => x.kind === k) || {}).name}: ${st.error}`, 5000);
  renderServers();
}

function srvOnTransfer({ kind, info }) {
  const had = SRV.log.has(info.id);
  const it = { ...info, srv: kind };
  if (had) SRV.log.set(info.id, it);
  else SRV.log = new Map([[info.id, it], ...SRV.log]);
  if (SRV.st[kind]) SRV.st[kind].active = [...SRV.log.values()].filter(i => i.srv === kind && i.state === 'running').length;
  renderServers();
}

async function srvClearLog() {
  for (const d of SRV_DEF) { try { srvApply(d.kind, await api.srv.clearLog(d.kind)); } catch (_) {} }
}

function srvExamples(k, st, ip) {
  const p = st.port, u = st.user || 'benutzer';
  switch (k) {
    case 'tftp': return [`copy running-config tftp://${ip}${p === 69 ? '' : ':' + p}/`, `curl -O tftp://${ip}${p === 69 ? '' : ':' + p}/datei.bin`];
    case 'ftp': return [`ftp://${st.anonymous && !st.user ? '' : u + '@'}${ip}${p === 21 ? '' : ':' + p}/`, `copy running-config ftp://${u}:<passwort>@${ip}/`];
    case 'http': return [`http://${ip}${p === 80 ? '' : ':' + p}/`, `curl ${st.auth ? `-u ${u} ` : ''}-T datei.bin http://${ip}${p === 80 ? '' : ':' + p}/`];
    case 'ssh': return [`sftp -P ${p} ${u}@${ip}`, `scp -O -P ${p} datei.bin ${u}@${ip}:/`, `copy running-config scp://${u}@${ip}/`];
    case 'syslog': return [`logging host ${ip}${p === 514 ? '' : ' transport udp port ' + p}`, IS_WIN ? `` : `logger -n ${ip} -P ${p} "Test von MacT-1000"`].filter(Boolean);
    case 'ntp': return [`ntp server ${ip}`, IS_WIN ? `w32tm /stripchart /computer:${ip} /samples:1 /dataonly` : `sntp ${ip}`];
    default: return [];
  }
}

function renderServers() {
  const running = SRV_DEF.filter(d => SRV.st[d.kind] && SRV.st[d.kind].running);
  const ind = $('#srv-ind');
  if (ind) { ind.hidden = !running.length; ind.textContent = 'Server: ' + running.map(d => d.name).join(', '); }
  if (!SRV.built || $('#side-servers').hidden) return;
  $('#srv-summary').textContent = running.length ? `${running.length} von ${SRV_DEF.length} läuft` : 'alle gestoppt';
  $('#srv-summary').className = 'tftp-state' + (running.length ? ' on' : '');
  for (const d of SRV_DEF) {
    const k = d.kind, st = SRV.st[k] || {}, run = !!st.running;
    const card = $(sid(k, 'card'));
    card.classList.toggle('open', SRV.open === k);
    card.classList.toggle('running', run);
    $(sid(k, 'body')).hidden = SRV.open !== k;
    const state = $(sid(k, 'state'));
    state.textContent = run ? (st.active ? `läuft · ${st.active} aktiv` : 'läuft') : 'gestoppt';
    state.className = 'tftp-state' + (run ? ' on' : '');
    $(sid(k, 'portlbl')).textContent = ':' + (run ? st.port : ($(sid(k, 'port')).value || d.port));
    const q = $(sid(k, 'quick')); q.textContent = run ? 'Stopp' : 'Start'; q.classList.toggle('danger', run);
    for (const f of ['dir', 'port', 'host', 'pick', 'write', 'user', 'pass', 'anon', 'list', 'keys', 'del']) { const el = $(sid(k, f)); if (el) el.disabled = run; }
    for (const el of $$(`#srv-${k}-card [data-xf]`)) el.disabled = run;
    const wr = $(sid(k, 'write'));
    if (wr) $(sid(k, 'over')).disabled = run || !wr.checked;
    if (run) {
      if ($(sid(k, 'dir'))) $(sid(k, 'dir')).value = st.root;
      $(sid(k, 'port')).value = st.port;
      if (wr) { wr.checked = st.allowWrite; $(sid(k, 'over')).checked = st.overwrite; }
      for (const [f, val] of Object.entries(st.extra || {})) { const el = $(`#srv-${k}-x-${f}`); if (!el) continue; if (el.type === 'checkbox') el.checked = !!val; else el.value = val ?? ''; }
      if ($(sid(k, 'del'))) $(sid(k, 'del')).checked = st.allowDelete;
      if ($(sid(k, 'user'))) $(sid(k, 'user')).value = st.user || '';
    }
    srvHostOptions(k, $(sid(k, 'host')), run ? st.host : ($(sid(k, 'host')).value || (SRV.cfg[k] || {}).host || '0.0.0.0'));
    if (k === 'dhcp' && !run) dhcpSuggest(false);
    const btn = $(sid(k, 'toggle'));
    btn.textContent = run ? 'Stoppen' : 'Starten';
    btn.className = 'btn small ' + (run ? 'danger' : 'primary');
    const info = $(sid(k, 'info'));
    info.innerHTML = '';
    if (run) {
      const addrs = st.host === '0.0.0.0' ? (st.addresses || []).map(a => a.address) : [st.host];
      const rights = st.allowWrite ? `Lesen und Schreiben${st.overwrite ? ', Überschreiben' : ''}${st.allowDelete ? ', Löschen' : ''}` : 'Nur Lesen';
      if (k === 'dhcp') srvDhcpInfo(info, st);
      else info.append(h('div', null, 'Erreichbar unter: ', h('b', null, addrs.length ? addrs.map(a => `${a}:${st.port}`).join(', ') : 'keine Netzwerkadresse')));
      if (!d.noRights) info.append(h('div', null, rights + (k === 'ftp' && st.anonymous ? ' · anonym erlaubt' : '') + (k === 'http' && !st.auth ? ' · ohne Anmeldung' : '')));
      if (k === 'syslog') info.append(h('div', null, `${st.received || 0} Meldungen · Datei: `, h('b', null, st.file || '')), st.extra && st.extra.tcp ? h('div', null, 'UDP und TCP') : null);
      if (k === 'ntp') info.append(h('div', null, `Stratum ${(st.extra || {}).stratum || 3} · ${st.requests || 0} Anfragen beantwortet`));
      if (k === 'ssh' && st.fingerprint) info.append(h('div', null, 'Host-Schlüssel: ', h('b', null, st.fingerprint)));
      for (const ex of srvExamples(k, st, addrs[0] || '<IP-des-Mac>')) {
        info.append(h('div', { class: 'tftp-ex', title: 'Beispiel – klicken zum Kopieren', onclick: () => { api.writeClipboard(ex); toast('Beispiel kopiert'); } }, ex));
      }
    } else {
      info.append(h('div', null, d.hint));
      if ((parseInt($(sid(k, 'port')).value, 10) || d.port) < 1024) info.append(h('div', { class: 'tftp-hint' }, IS_WIN ? 'Ports unter 1024 sind Standard-Ports. Die Windows-Firewall fragt ggf. beim ersten Start, ob eingehende Verbindungen erlaubt werden sollen.' : 'Ports unter 1024 sind Standard-Ports. Die macOS-Firewall fragt ggf. beim ersten Start, ob eingehende Verbindungen erlaubt werden sollen.'));
      if (k === 'ssh' && st.fingerprint) info.append(h('div', null, 'Host-Schlüssel: ', h('b', null, st.fingerprint)));
    }
  }

  const list = $('#srv-log');
  list.innerHTML = '';
  const items = [...SRV.log.values()];
  if (!items.length) list.append(h('div', { class: 'tftp-empty' }, running.length ? 'Noch keine Übertragungen.' : ''));
  for (const i of items.slice(0, 150)) {
    const name = (SRV_DEF.find(x => x.kind === i.srv) || {}).name || i.srv;
    const pct = i.size ? Math.min(100, Math.round(i.bytes / i.size * 100)) : (i.state === 'done' ? 100 : 0);
    const ev = SRV_EVENT_KINDS.has(i.kind);
    const arrow = i.kind === 'auth' ? '!' : ev ? '•' : i.kind === 'get' ? '↑' : '↓';
    const statusText = ev ? [i.detail, new Date(i.ended).toLocaleTimeString(LOC())].filter(Boolean).join(' · ')
      : i.state === 'error' ? i.error
      : i.state === 'done' ? `${i.kind === 'get' ? 'gesendet' : 'empfangen'} · ${fmtSize(i.bytes)} · ${new Date(i.ended).toLocaleTimeString(LOC())}`
        : `${fmtSize(i.bytes)}${i.size ? ' von ' + fmtSize(i.size) : ''}`;
    const who = String(i.peer || '').replace(/:\d+$/, '');
    list.append(h('div', { class: 'fx-job ' + i.state + (ev ? ' srv-event' : ''), title: ev ? `${name}: ${i.file}\n${i.peer}` : `${name} · ${i.kind === 'auth' ? 'Anmeldung' : i.kind === 'get' ? 'Gerät lädt herunter' : 'Gerät lädt hoch'}: ${i.file}\n${i.peer}${i.user ? ' · ' + i.user : ''}` },
      h('div', { class: 'fx-job-top' }, h('span', { class: 'tftp-arrow' }, arrow), h('span', { class: 'srv-tag' }, name), h('span', { class: 'fx-job-name' }, i.file), h('span', { class: 'tftp-peer' }, who)),
      i.kind === 'auth' || ev ? null : h('div', { class: 'fx-bar' }, h('div', { style: { width: pct + '%' } })),
      h('div', { class: 'fx-job-status' }, statusText)));
  }
  const done = items.filter(i => i.state === 'done' && !SRV_EVENT_KINDS.has(i.kind)).length, err = items.filter(i => i.state === 'error').length;
  const evs = items.filter(i => SRV_EVENT_KINDS.has(i.kind)).length;
  $('#srv-count').textContent = items.length ? [done ? `${done} fertig` : '', evs ? `${evs} Ereignisse` : '', err ? `${err} Fehler` : ''].filter(Boolean).join(' · ') : '';
}

async function toggleServersPanel() {
  if (!$('#sidebar').hidden && !$('#side-servers').hidden) { setSideTab('sessions'); return; }
  if (S.settings.sidebarVisible === false) await saveSettings({ sidebarVisible: true });
  setSideTab('servers');
}

async function initServers() {
  try {
    const all = await api.srv.all();
    for (const [k, v] of Object.entries(all)) { SRV.cfg[k] = v.config || {}; SRV.st[k] = v.status || {}; }
  } catch (_) {}
  srvBuild();
  for (const d of SRV_DEF) if (SRV.st[d.kind]) srvApply(d.kind, SRV.st[d.kind]);
  api.srv.onTransfer(srvOnTransfer);
  api.srv.onStatus(({ kind, status }) => srvApply(kind, status));
  $('#srv-ind').addEventListener('click', () => setSideTab('servers'));
  renderServers();
}
