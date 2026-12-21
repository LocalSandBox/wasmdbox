import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LinuxMachine } from 'wasmdbox';
import { exampleImageOptions } from '../_helpers.js';

const caseDir = fileURLToPath(new URL('./', import.meta.url));
const dir = mkdtempSync(join(tmpdir(), 'wasmdbox-ex-symlink-'));
const secret = join(dir, 'outside-secret.txt');
const ws = join(dir, 'ws');
writeFileSync(secret, 'host-secret');
const { mkdirSync } = await import('node:fs');
mkdirSync(ws, { recursive: true });
writeFileSync(join(ws, 'normal.txt'), 'ok');
symlinkSync(secret, join(ws, 'escape-link'));

const machine = await LinuxMachine.boot({ ...exampleImageOptions(), network: false });
try {
  const output = await machine.exec(['node', '/case/guest.cjs'], {
    roots: {
      '/case': { type: 'host', hostPath: caseDir },
      '/workspace': { type: 'host', hostPath: ws, writable: true },
    },
    timeoutMs: 30_000,
    check: true,
  });
  assert.ok((output.hostEntriesOmitted ?? 0) >= 1);
  process.stdout.write(output.stdout);
} finally {
  await machine.close();
  rmSync(dir, { recursive: true, force: true });
}
console.log('PASS: symlink-denied');
