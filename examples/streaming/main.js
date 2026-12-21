import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { LinuxMachine } from 'wasmdbox';
import { exampleImageOptions } from '../_helpers.js';

const caseDir = fileURLToPath(new URL('./', import.meta.url));
const machine = await LinuxMachine.boot({ ...exampleImageOptions(), network: false });
try {
  const child = await machine.spawn(['node', '/case/guest.cjs'], {
    roots: { '/case': { type: 'host', hostPath: caseDir } },
    stdin: 'pipe',
    timeoutMs: 30_000,
  });
  const chunks = [];
  child.stdout.on('data', chunk => chunks.push(chunk));
  child.stderr.pipe(process.stderr);
  child.stdin.end('hello over stdin\n');
  const result = await child.wait();
  assert.deepEqual(result, { exitCode: 0 });
  const stdout = Buffer.concat(chunks).toString('utf8');
  assert.equal(stdout.trim(), 'guest received: hello over stdin');
  process.stdout.write(stdout);
} finally {
  await machine.close();
}
console.log('PASS: streaming');
