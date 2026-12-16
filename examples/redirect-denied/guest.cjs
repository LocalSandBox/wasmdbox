'use strict';

const assert = require('node:assert/strict');

async function main() {
  await assert.rejects(fetch(process.env.API_URL, {
    headers: { authorization: `Bearer ${process.env.API_KEY}` },
  }));
  console.log('Redirect to a disallowed target failed closed.');
}

main().catch(err => { console.error(err); process.exitCode = 1; });
