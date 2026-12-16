'use strict';

const assert = require('node:assert/strict');

async function main() {
  const response = await fetch(process.env.DOCS_URL, {
    headers: { 'x-docs-route': process.env.DOCS_ROUTE },
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { matched: true });
  console.log('Docs domain uses its own scoped header secret.');
}

main().catch(err => { console.error(err); process.exitCode = 1; });
