// The browser scripts share one global scope: a name declared twice stops the whole second file from loading.
'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const PUB = path.join(__dirname, '..', 'public');

test('no two scripts of the page declare the same top-level name', () => {
  const files = [...fs.readFileSync(path.join(PUB, 'index.html'), 'utf8').matchAll(/<script src="\/([\w-]+\.js)">/g)].map(m => m[1]); assert.ok(files.length >= 8);
  const src = files.map(f => fs.readFileSync(path.join(PUB, f), 'utf8'));
  for (const [i, f] of files.entries()) assert.doesNotThrow(() => new vm.Script(src[i], { filename: f }));
  // compiling them as one script reports a repeated const or let without running anything
  assert.doesNotThrow(() => new vm.Script(src.join('\n;\n')));
});
