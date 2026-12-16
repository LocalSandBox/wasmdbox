import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { LinuxMachine } from 'wasmdbox';
import { exampleImageOptions } from '../_helpers.js';

const caseDir = fileURLToPath(new URL('./', import.meta.url));
let connections = 0;
const trap = createServer(s => { connections++; s.destroy(); });
await new Promise(resolve => trap.listen(0, '127.0.0.1', resolve));
const { port } = trap.address();

const machine = await LinuxMachine.boot({ ...exampleImageOptions(), network: false });
try {
  const output = await machine.exec(['node', '/case/guest.cjs', String(port)], {
    roots: { '/case': { hostPath: caseDir, readOnly: true } },
    timeoutMs: 30_000,
    check: true,
  });
  assert.equal(connections, 0);
  process.stdout.write(output.stdout);
} finally {
  await machine.close();
  await new Promise(resolve => trap.close(resolve));
}
console.log('PASS: tcp-loopback-denied');
