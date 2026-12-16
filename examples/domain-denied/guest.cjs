'use strict';

const assert = require('node:assert/strict');

async function main() {
  await assert.rejects(fetch(process.env.DENIED_URL));
  console.log('Disallowed domain failed closed.');
}

main().catch(err => { console.error(err); process.exitCode = 1; });
