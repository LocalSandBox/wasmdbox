'use strict';

const assert = require('node:assert/strict');

assert.equal(process.env.HOST_ONLY_EXAMPLE_SECRET, undefined);
console.log('Host environment variables are not inherited by guest.');
