/**
 * @fileoverview The style sheet: the fallbacks for TVs whose engine has no
 * `inset`, no `aspect-ratio`, and no `min()`.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const {test, runTests} = require('./vod-harness');

const APP =
    process.env.APP_DIR || path.join(__dirname, '..', '..', 'IPTVUltra');
const css = fs.readFileSync(path.join(APP, 'style.css'), 'utf8');

test('each inset has top, right, bottom, and left before it', () => {
  const all = css.match(/^ +inset:/gm).length;
  const good =
      css.match(
             /top: 0(.*);\n +right: 0\1;\n +bottom: 0\1;\n +left: 0\1;\n +inset: 0\1;/g) ||
      [];
  assert.strictEqual(good.length, all);
});

test('each box with an aspect-ratio has a fallback', () => {
  const i = css.indexOf('@supports not (aspect-ratio: 1)');
  assert.ok(i > 0);
  const main = css.slice(0, i), old = css.slice(i);
  for (const m of main.matchAll(/^(\.[\w-]+) \{[^}]*aspect-ratio:/gm))
    assert.ok(old.includes(m[1]), m[1]);
});

test('each width with min() has a plain width before it', () => {
  for (const m of css.matchAll(/^(.*)\n +width: min\(/gm))
    assert.match(m[1], /^ +width: \d+px;/);
});

runTests();
