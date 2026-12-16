import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { LinuxMachine } from 'wasmdbox';
import { exampleImageOptions, startHttpsFixture } from '../_helpers.js';

const caseDir = fileURLToPath(new URL('./', import.meta.url));
const fixture = await startHttpsFixture(['docs.demo.test'], (req, res, _body, seen) => {
  const record = { matched: req.headers['x-docs-route'] === 'real-docs-route-secret' };
  seen.push(record);
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify(record));
});

const machine = await LinuxMachine.boot({
  ...exampleImageOptions(),
  network: {
    allow: ['docs.demo.test'],
    dns: { 'docs.demo.test': ['127.0.0.1'] },
    caCerts: [fixture.ca],
  },
});
try {
  const result = await machine.exec(['node', '/case/guest.cjs'], {
    roots: { '/case': { hostPath: caseDir, readOnly: true } },
    env: { DOCS_URL: `https://docs.demo.test:${fixture.port}/docs` },
    secrets: {
      DOCS_ROUTE: { value: 'real-docs-route-secret', hosts: ['docs.demo.test'], ports: [fixture.port] },
    },
    timeoutMs: 30_000,
    check: true,
  });
  process.stdout.write(result.stdout);
  assert.deepEqual(fixture.seen, [{ matched: true }]);
} finally {
  await machine.close();
  await fixture.close();
}
console.log('PASS: docs-route-header');
