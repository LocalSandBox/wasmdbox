'use strict';

const assert = require('node:assert/strict');

async function main() {
  const response = await fetch(process.env.DOCS_URL, {
    headers: { authorization: `Bearer ${process.env.API_KEY}` },
  });
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.receivedPlaceholder, true);
  assert.equal(data.leakedSecret, false);
  console.log('Other domains receive only the placeholder, never the API credential.');
}

main().catch(err => { console.error(err); process.exitCode = 1; });
