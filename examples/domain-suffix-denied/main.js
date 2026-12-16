import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { LinuxMachine } from 'wasmdbox';
import { exampleImageOptions, startHttpsFixture } from '../_helpers.js';

const caseDir = fileURLToPath(new URL('./', import.meta.url));
const fixture = await startHttpsFixture(['api.demo.test.attacker.test'], (_req, res) => {
  res.writeHead(200);
  res.end('unreachable');
});

const machine = await LinuxMachine.boot({
  ...exampleImageOptions(),
  network: {
    allow: ['api.demo.test'],
    dns: { 'api.demo.test.attacker.test': ['127.0.0.1'] },
    caCerts: [fixture.ca],
  },
});
try {
  const result = await machine.exec(['node', '/case/guest.cjs'], {
    roots: { '/case': { hostPath: caseDir, readOnly: true } },
    env: { SUFFIX_URL: `https://api.demo.test.attacker.test:${fixture.port}/` },
    timeoutMs: 30_000,
    check: true,
  });
  assert.equal(fixture.connections, 0);
  process.stdout.write(result.stdout);
} finally {
  await machine.close();
  await fixture.close();
}
console.log('PASS: domain-suffix-denied');
