#!/usr/bin/env node
/* Syntax-check every executable inline <script> in index.html with `new vm.Script`,
 * mirroring the extraction done by .github/workflows/node.js.yml but without
 * requiring Python. Also checks sw.js and every test file. */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');

const scripts = [];
const re = /<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi;
let m;
while ((m = re.exec(html)) !== null) {
  const attrs = m[1] || '';
  const body = m[2] || '';
  if (/\bsrc\s*=/.test(attrs)) continue;
  const typeMatch = /\btype\s*=\s*["']?([^"'\s>]+)/i.exec(attrs);
  const type = typeMatch ? typeMatch[1].toLowerCase() : '';
  if (type && !['module', 'text/javascript', 'application/javascript'].includes(type)) continue;
  if (!body.trim()) continue;
  scripts.push(body);
}

let checked = 0;
let failed = 0;
scripts.forEach((code, i) => {
  try {
    new vm.Script(code, { filename: 'index.html#inline-' + (i + 1) });
    checked++;
  } catch (e) {
    failed++;
    console.error('Syntax error in inline script #' + (i + 1) + ': ' + e.message);
  }
});

for (const rel of ['sw.js', 'tests/sw-offline.test.js']) {
  try {
    new vm.Script(fs.readFileSync(path.join(ROOT, rel), 'utf8'), { filename: rel });
    checked++;
  } catch (e) {
    failed++;
    console.error('Syntax error in ' + rel + ': ' + e.message);
  }
}

console.log(checked + ' scripts OK, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
