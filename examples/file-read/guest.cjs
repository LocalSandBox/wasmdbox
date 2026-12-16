'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');

assert.equal(fs.readFileSync('/workspace/visible.txt', 'utf8'), 'visible to guest\n');
console.log('Read mounted file successfully.');
