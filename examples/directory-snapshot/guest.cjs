'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');

assert.equal(fs.readFileSync('/workspace/hello.txt', 'utf8'), 'original fixture content\n');
fs.writeFileSync('/workspace/hello.txt', 'edited snapshot copy\n');
assert.equal(fs.readFileSync('/workspace/hello.txt', 'utf8'), 'edited snapshot copy\n');
console.log('Guest edited snapshot copy without touching host fixtures.');
