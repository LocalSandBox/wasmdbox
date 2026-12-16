import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { LinuxMachine } from 'wasmdbox';
import { exampleImageOptions, startHttpsFixture } from '../_helpers.js';

const caseDir = fileURLToPath(new URL('./', import.meta.url));
const secret = 'real-multi-surface-secret';
const fixture = await startHttpsFixture(['api.demo.test'], (req, res, body, seen) => {
  const parsed = JSON.parse(body);
  const record = {
    url: req.url === `/v1/${secret}?key=${secret}`,
    header: req.headers.authorization === `Bearer ${secret}`,
    body: parsed.key === secret && parsed.nested?.key === secret,
  };
  seen.push(record);
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify(record));
});

const machine = await LinuxMachine.boot({
  ...exampleImageOptions(),
  network: {
    allow: ['api.demo.test'],
    dns: { 'api.demo.test': ['127.0.0.1'] },
    caCerts: [fixture.ca],
  },
});
try {
  const result = await machine.exec(['node', '/case/guest.cjs'], {
    roots: { '/case': { hostPath: caseDir, readOnly: true } },
    env: { API_URL: `https://api.demo.test:${fixture.port}/v1` },
    secrets: {
      API_KEY: { value: secret, hosts: ['api.demo.test'], ports: [fixture.port] },
    },
    timeoutMs: 30_000,
    check: true,
  });
  process.stdout.write(result.stdout);
  assert.deepEqual(fixture.seen, [{ url: true, header: true, body: true }]);
} finally {
  await machine.close();
  await fixture.close();
}
console.log('PASS: secret-substitution');
