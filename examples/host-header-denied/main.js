import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { LinuxMachine } from 'wasmdbox';
import { exampleImageOptions, startHttpsFixture } from '../_helpers.js';

const caseDir = fileURLToPath(new URL('./', import.meta.url));
const fixture = await startHttpsFixture(['api.demo.test'], (_req, res, _body, seen) => {
  seen.push('unexpected');
  res.writeHead(200);
  res.end('ok');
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
    env: { API_URL: `https://api.demo.test:${fixture.port}/spoof` },
    secrets: {
      API_KEY: { value: 'host-only-token', hosts: ['api.demo.test'], ports: [fixture.port] },
    },
    timeoutMs: 30_000,
    check: true,
  });
  assert.deepEqual(fixture.seen, []);
  process.stdout.write(result.stdout);
} finally {
  await machine.close();
  await fixture.close();
}
console.log('PASS: host-header-denied');
