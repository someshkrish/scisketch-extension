import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
const locales = Object.fromEntries(['en', 'ta', 'hi'].map((l) => [l, JSON.parse(read(`src/_locales/${l}/messages.json`))]));
const placeholders = (m) => Object.keys(m.placeholders || {}).sort().join(',');

test('Tamil and Hindi have every key English has, with the same placeholders, and nothing extra', () => {
  const keys = Object.keys(locales.en).sort();
  for (const l of ['ta', 'hi']) {
    assert.deepEqual(Object.keys(locales[l]).sort(), keys, `${l} keys differ from en`);
    for (const k of keys) {
      assert.ok(locales[l][k].message.trim(), `${l}.${k} is empty`);
      assert.equal(placeholders(locales[l][k]), placeholders(locales.en[k]), `${l}.${k} placeholders differ`);
      for (const name of Object.keys(locales[l][k].placeholders || {})) {
        assert.ok(locales[l][k].message.includes(`$${name.toUpperCase()}$`), `${l}.${k} does not use $${name.toUpperCase()}$`);
      }
    }
  }
});

test('every string the popup, the worker and the manifest ask for exists', () => {
  const sources = [read('src/popup/popup.html'), read('manifest.template.json'), ...['popup/popup.js', 'popup/imageform.js', 'popup/videoview.js', 'background.js', 'lib/menu.js'].map((f) => read(`src/${f}`))];
  const used = new Set();
  for (const src of sources) {
    for (const m of src.matchAll(/data-i18n(?:-placeholder|-aria)?="([A-Za-z0-9_]+)"/g)) used.add(m[1]);
    for (const m of src.matchAll(/__MSG_([A-Za-z0-9_]+)__/g)) used.add(m[1]);
    for (const m of src.matchAll(/\bt\('([A-Za-z0-9_]+)'/g)) used.add(m[1]);
  }
  const missing = [...used].filter((k) => !(k in locales.en) && !/^scope_/.test(k));
  assert.deepEqual(missing, []);
  assert.ok(used.size > 40, 'the scan found suspiciously few keys');
});
