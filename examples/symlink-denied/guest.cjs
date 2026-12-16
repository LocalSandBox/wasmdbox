'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');

assert.deepEqual(fs.readdirSync('/workspace'), ['normal.txt']);
assert.throws(() => fs.readFileSync('/workspace/escape-link', 'utf8'));
assert.throws(() => fs.symlinkSync('/etc/passwd', '/workspace/guest-link'));
console.log('Host escape symlinks are hidden and guest symlink creation is blocked.');
