'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');

fs.writeFileSync('/tmp/note.txt', 'written inside private guest tmpfs\n');
assert.equal(fs.readFileSync('/tmp/note.txt', 'utf8'), 'written inside private guest tmpfs\n');
console.log('Wrote and read ephemeral guest file.');
