import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { LinuxMachine } from 'wasmdbox';
import { exampleImageOptions } from '../_helpers.js';

const caseDir = fileURLToPath(new URL('./', import.meta.url));
const machine = await LinuxMachine.boot({ ...exampleImageOptions(), network: false });
try {
  const child = await machine.spawn(['node', '/case/guest.cjs'], {
    roots: { '/case': { hostPath: caseDir, readOnly: true } },
    stdin: 'pipe',
    timeoutMs: 30_000,
  });
  const chunks = [];
  child.stdout.on('data', chunk => chunks.push(chunk.toString('utf8')));
  child.stdin.end('hello over stdin\n');
  const result = await child.wait();
  assert.equal(result.exitCode, 0, result.stderr);
  assert.equal(result.stdout.trim(), 'guest received: hello over stdin');
  assert.equal(chunks.join(''), result.stdout);
  process.stdout.write(result.stdout);
} finally {
  await machine.close();
}
console.log('PASS: streaming');
