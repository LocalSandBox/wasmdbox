'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');

assert.equal(fs.readFileSync('/mounted/hello.txt', 'utf8'), 'updated after boot\n');
const config = JSON.parse(fs.readFileSync('/mounted/nested/config.json', 'utf8'));
assert.equal(config.message, 'nested host file is visible');
assert.deepEqual(fs.readdirSync('/mounted').sort(), ['hello.txt', 'nested']);
assert.throws(() => fs.writeFileSync('/mounted/hello.txt', 'blocked\n'));
assert.throws(() => fs.writeFileSync('/mounted/new.txt', 'blocked\n'));
console.log('Read-only host mount reflects bumped host edits and rejects writes.');
