/**
 * @fileoverview Runs each unit test file (*.test.js) of this directory in its
 * own process. The tests need only Node.js: no browser, server, or package.
 *
 * Usage: node run.js   (exit code 1 when a test fails)
 */
const {spawnSync} = require('child_process');
const fs = require('fs');
const path = require('path');

const files =
    fs.readdirSync(__dirname).filter((f) => f.endsWith('.test.js')).sort();
let failed = 0;
for (const f of files) {
  console.log(`== ${f}`);
  const r = spawnSync(
      process.execPath, [path.join(__dirname, f)], {stdio: 'inherit'});
  if (r.status !== 0) failed++;
}
console.log(
    failed ? `${failed} of ${files.length} test files failed` :
             `all ${files.length} test files OK`);
process.exit(failed ? 1 : 0);
