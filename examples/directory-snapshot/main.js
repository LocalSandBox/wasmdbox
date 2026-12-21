import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LinuxMachine } from 'wasmdbox';
import { exampleImageOptions } from '../_helpers.js';

const caseDir = fileURLToPath(new URL('./', import.meta.url));
const fixturesDir = fileURLToPath(new URL('./fixtures', import.meta.url));
const snapshotDir = mkdtempSync(join(tmpdir(), 'wasmdbox-ex-snap-'));
cpSync(fixturesDir, snapshotDir, { recursive: true });

const machine = await LinuxMachine.boot({ ...exampleImageOptions(), network: false });
try {
  const output = await machine.exec(['node', '/case/guest.cjs'], {
    roots: {
      '/case': { type: 'host', hostPath: caseDir },
      '/workspace': { type: 'host', hostPath: snapshotDir, writable: true },
    },
    timeoutMs: 30_000,
    check: true,
  });
  assert.equal(readFileSync(join(fixturesDir, 'hello.txt'), 'utf8'), 'original fixture content\n');
  assert.equal(readFileSync(join(snapshotDir, 'hello.txt'), 'utf8'), 'edited snapshot copy\n');
  process.stdout.write(output.stdout);
} finally {
  await machine.close();
  rmSync(snapshotDir, { recursive: true, force: true });
}
console.log('PASS: directory-snapshot');
