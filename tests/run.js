#!/usr/bin/env node
/* Run every offline test in this directory. `node tests/run.js` */
'use strict';
const { spawnSync } = require('child_process');
const path = require('path');

const files = ['sw-offline.test.js', 'loader-marker.test.js', 'check-syntax.js'];
let failed = 0;
for (const file of files) {
  process.stdout.write('\n=== ' + file + ' ===\n');
  const result = spawnSync(process.execPath, [path.join(__dirname, file)], { stdio: 'inherit' });
  if (result.status !== 0) failed++;
}
process.exit(failed ? 1 : 0);
