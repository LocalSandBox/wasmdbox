import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { CommandError, LinuxMachine, MachineError } from 'wasmdbox';
import { exampleImageOptions } from '../_helpers.js';

const caseDir = fileURLToPath(new URL('./', import.meta.url));
const machine = await LinuxMachine.boot({ ...exampleImageOptions(), network: false });
try {
  const result = await machine.exec(['node', '/case/guest.cjs'], {
    roots: { '/case': { hostPath: caseDir, readOnly: true } },
    timeoutMs: 30_000,
  });
  assert.equal(result.exitCode, 7);
  assert.match(result.stderr, /guest rejected the input/);

  await assert.rejects(
    machine.exec(['node', '/case/guest.cjs'], {
      roots: { '/case': { hostPath: caseDir, readOnly: true } },
      check: true,
      timeoutMs: 30_000,
    }),
    err => err instanceof CommandError && err.code === 'NON_ZERO_EXIT' && err.result?.exitCode === 7,
  );

  await assert.rejects(
    machine.exec([]),
    err => err instanceof MachineError && err.code === 'INVALID_OPTIONS',
  );
} finally {
  await machine.close();
}
console.log('PASS: command-errors');
