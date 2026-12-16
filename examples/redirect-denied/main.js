import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { LinuxMachine } from 'wasmdbox';
import { exampleImageOptions, startHttpsFixture } from '../_helpers.js';

const caseDir = fileURLToPath(new URL('./', import.meta.url));
const denied = await startHttpsFixture(['blocked.demo.test'], (_req, res) => {
  res.writeHead(200);
  res.end('unreachable');
});
const api = await startHttpsFixture(['api.demo.test'], (_req, res) => {
  res.writeHead(302, { location: `https://blocked.demo.test:${denied.port}/escaped` });
  res.end();
});

const machine = await LinuxMachine.boot({
  ...exampleImageOptions(),
  network: {
    allow: ['api.demo.test'],
    dns: { 'api.demo.test': ['127.0.0.1'], 'blocked.demo.test': ['127.0.0.1'] },
    caCerts: [api.ca, denied.ca],
  },
});
try {
  const result = await machine.exec(['node', '/case/guest.cjs'], {
    roots: { '/case': { hostPath: caseDir, readOnly: true } },
    env: { API_URL: `https://api.demo.test:${api.port}/start` },
    secrets: {
      API_KEY: { value: 'host-only-token', hosts: ['api.demo.test'], ports: [api.port] },
    },
    timeoutMs: 30_000,
    check: true,
  });
  assert.equal(denied.connections, 0);
  process.stdout.write(result.stdout);
} finally {
  await machine.close();
  await api.close();
  await denied.close();
}
console.log('PASS: redirect-denied');
