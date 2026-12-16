import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { LinuxMachine } from 'wasmdbox';
import { exampleImageOptions, startHttpsFixture } from '../_helpers.js';

const caseDir = fileURLToPath(new URL('./', import.meta.url));
const fixture = await startHttpsFixture(['api.demo.test', 'docs.demo.test'], (req, res, _body, seen) => {
  const auth = req.headers.authorization || '';
  const record = {
    receivedPlaceholder: /^Bearer sandbox-[a-f0-9]{120}$/.test(auth),
    leakedSecret: auth.includes('host-only-api-secret'),
  };
  seen.push(record);
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify(record));
});

const machine = await LinuxMachine.boot({
  ...exampleImageOptions(),
  network: {
    allow: ['api.demo.test', 'docs.demo.test'],
    dns: { 'api.demo.test': ['127.0.0.1'], 'docs.demo.test': ['127.0.0.1'] },
    caCerts: [fixture.ca],
  },
});
try {
  const result = await machine.exec(['node', '/case/guest.cjs'], {
    roots: { '/case': { hostPath: caseDir, readOnly: true } },
    env: { DOCS_URL: `https://docs.demo.test:${fixture.port}/docs` },
    secrets: {
      API_KEY: { value: 'host-only-api-secret', hosts: ['api.demo.test'], ports: [fixture.port] },
    },
    timeoutMs: 30_000,
    check: true,
  });
  process.stdout.write(result.stdout);
  assert.deepEqual(fixture.seen, [{ receivedPlaceholder: true, leakedSecret: false }]);
} finally {
  await machine.close();
  await fixture.close();
}
console.log('PASS: docs-no-authorization');
