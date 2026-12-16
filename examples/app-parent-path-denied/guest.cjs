'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');

assert.throws(() => fs.readFileSync('/app/../package.json', 'utf8'), { code: 'ENOENT' });
console.log('Parent of /app exposes no unmounted host files.');
