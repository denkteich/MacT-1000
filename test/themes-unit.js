'use strict';
/* Unit: eigene Farbschemas prüfen, neben den eingebauten verfügbar machen, beim Import zusammenführen.
 * Aufruf: node test/themes-unit.js */
const assert = require('node:assert/strict');
const T = require('../renderer/themes.js');

// Farbeingaben
assert.equal(T.normColor('#AbCdEf'), '#abcdef');
assert.equal(T.normColor(' abc '), '#aabbcc');
for (const bad of ['', '#12', '#12345', 'red', 'url(x)', null, undefined, '#1234567']) assert.equal(T.normColor(bad), '', String(bad));
assert.equal(Math.round(T.colorContrast('#000000', '#ffffff')), 21);
assert.equal(T.colorContrast('#123456', '#123456'), 1);

// eingebaute Schemas vollständig, hell/dunkel wie bisher
for (const id of T.BUILTIN_THEMES) {
  for (const k of T.THEME_COLORS) assert.ok(T.normColor(T.THEMES[id][k]), `${id}.${k}`);
  assert.equal(T.themeIsLight(T.THEMES[id]), T.LIGHT_THEMES.has(id), id);
}

// Prüfen: fremde/unvollständige Einträge
assert.equal(T.cleanTheme(null), null);
assert.equal(T.cleanTheme({ id: 'standard', name: 'x' }), null, 'eingebaute lassen sich nicht überschreiben');
assert.equal(T.cleanTheme({ id: '__proto__' }), null);
const c = T.cleanTheme({ id: 'custom-a1', name: '  Mein  ', background: '#FFF', red: 'expression(1)', extra: 1 });
assert.equal(c.name, 'Mein'); assert.equal(c.background, '#ffffff'); assert.equal(c.red, T.THEMES.standard.red); assert.equal(c.extra, undefined); assert.equal(c.ui, 'auto');

// verfügbar machen, ändern, entfernen
T.syncCustomThemes([c, { id: 'custom-b', name: 'B', background: '#000', ui: 'light' }, { id: 'light', name: 'böse' }]);
assert.equal(T.THEMES['custom-a1'].name, 'Mein');
assert.ok(T.LIGHT_THEMES.has('custom-a1')); assert.ok(T.LIGHT_THEMES.has('custom-b'));
assert.equal(T.THEMES.light.name, 'Hell');
T.syncCustomThemes([{ ...c, background: '#000000' }]);
assert.ok(!T.LIGHT_THEMES.has('custom-a1')); assert.equal(T.THEMES['custom-b'], undefined);
T.syncCustomThemes(undefined);
assert.deepEqual(Object.keys(T.THEMES), T.BUILTIN_THEMES); assert.deepEqual([...T.LIGHT_THEMES], ['light', 'hellmut']);
console.log('themes-unit: OK');
