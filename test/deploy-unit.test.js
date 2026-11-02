// The live unit is copied from this file, and server.js can only free memory on request if Node was asked to allow it.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { ROOT } = require('./helpers');

test('the service starts Node with --expose-gc', () => {
  const unit = fs.readFileSync(path.join(ROOT, 'deploy/getflashed.service'), 'utf8');
  assert.match(unit, /^ExecStart=\S*node --expose-gc \S*server\.js$/m);
});
