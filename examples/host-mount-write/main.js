import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LinuxMachine } from 'wasmdbox';
import { exampleImageOptions } from '../_helpers.js';

const caseDir = fileURLToPath(new URL('./', import.meta.url));
const fixturesDir = fileURLToPath(new URL('./fixtures', import.meta.url));
const mountDir = mkdtempSync(join(tmpdir(), 'wasmdbox-ex-rw-'));
cpSync(fixturesDir, mountDir, { recursive: true });

const machine = await LinuxMachine.boot({ ...exampleImageOptions(), network: false });
try {
  const output = await machine.exec(['node', '/case/guest.cjs'], {
    roots: {
      '/case': { type: 'host', hostPath: caseDir },
      '/mounted': { type: 'host', hostPath: mountDir, writable: true },
    },
    timeoutMs: 30_000,
    check: true,
  });
  process.stdout.write(output.stdout);
  assert.equal(readFileSync(join(mountDir, 'hello.txt'), 'utf8'), 'written by guest\n');
  assert.equal(readFileSync(join(mountDir, 'nested/renamed.txt'), 'utf8'), 'new host file\n');
  assert.equal(readFileSync(join(mountDir, 'positioned.txt'), 'utf8'), '0123XYZ789');
  assert.equal(existsSync(join(mountDir, 'deleted.txt')), false);
} finally {
  await machine.close();
  rmSync(mountDir, { recursive: true, force: true });
}
console.log('PASS: host-mount-write');
