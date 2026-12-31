/**
 * @fileoverview Checks that shaka-player.compiled.js has the 2 changes of IPTV
 * Ultra. A new version of Shaka Player removes them: then a channel starts
 * slower, but it plays. See "Changes to Shaka Player" in README.md.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const APP =
    process.env.APP_DIR || path.join(__dirname, '..', '..', 'IPTVUltra');
const text =
    fs.readFileSync(path.join(APP, 'shaka-player.compiled.js'), 'utf8');
const CHANGES = {
  'the codec check reads the segment that a live channel starts with':
      '?Math.max(0,b.length-3):0;',
  'the quality stays after the codec check':
      'if(a.mimeType!=b.mimeType&&!a.segmentIndex==!b.segmentIndex)return!1;'
};
let failed = 0;
for (const [name, code] of Object.entries(CHANGES)) {
  try {
    assert.strictEqual(text.split(code).length - 1, 1);
    console.log(`  ok   ${name}`);
  } catch (_) {
    failed++;
    console.log(`  FAIL ${name}`);
  }
}
process.exit(failed ? 1 : 0);
