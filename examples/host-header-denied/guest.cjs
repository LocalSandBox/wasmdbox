'use strict';

const assert = require('node:assert/strict');
const https = require('node:https');

async function main() {
  const status = await new Promise((resolve, reject) => {
    const req = https.request(
      process.env.API_URL,
      {
        servername: new URL(process.env.API_URL).hostname,
        headers: { host: 'blocked.demo.test', authorization: `Bearer ${process.env.API_KEY}` },
      },
      res => {
        res.resume();
        res.on('end', () => resolve(res.statusCode));
      },
    );
    req.on('error', reject);
    req.end();
  });
  assert.ok(status >= 400 && status < 500, `Expected 4xx rejection, got ${status}`);
  console.log('MITM rejected mismatched Host header with HTTP', status);
}

main().catch(err => { console.error(err); process.exitCode = 1; });
