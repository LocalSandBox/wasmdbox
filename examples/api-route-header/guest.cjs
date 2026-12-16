'use strict';

const assert = require('node:assert/strict');

async function main() {
  const response = await fetch(process.env.API_URL, {
    headers: { 'x-api-route': process.env.API_ROUTE },
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { matched: true });
  console.log('Custom API header secret replaced.');
}

main().catch(err => { console.error(err); process.exitCode = 1; });
