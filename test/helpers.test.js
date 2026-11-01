// The test helpers clean up after themselves: a run must not fill the temp folder.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ROOT } = require('./helpers');

test('temporary folders made through the helpers are gone when the process exits', () => {
  // A child process of its own, with its own temp folder, so we can see what it leaves.
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'getflashed-helpers-'));
  try {
    const script = "const h = require('./test/helpers'); h.tempDir(); h.tempDir(); console.log('made')";
    const env = { ...process.env, TMPDIR: tmp, TEMP: tmp, TMP: tmp };
    const run = spawnSync(process.execPath, ['-e', script], { cwd: ROOT, env, encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /made/);
    assert.deepEqual(fs.readdirSync(tmp), []);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
