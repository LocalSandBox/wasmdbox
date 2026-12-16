import { cpSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LinuxMachine } from 'wasmdbox';
import { exampleImageOptions } from '../_helpers.js';

const caseDir = fileURLToPath(new URL('./', import.meta.url));
const fixturesDir = fileURLToPath(new URL('./fixtures', import.meta.url));
const mountDir = mkdtempSync(join(tmpdir(), 'wasmdbox-ex-ro-'));
cpSync(fixturesDir, mountDir, { recursive: true });

const machine = await LinuxMachine.boot({ ...exampleImageOptions(), network: false });
try {
  // Prime mount cache, then perform atomic host edit + bumpRootGeneration()
  await machine.exec(['cat', '/mounted/hello.txt'], {
    roots: { '/mounted': { hostPath: mountDir, readOnly: true } },
    check: true,
  });
  writeFileSync(join(mountDir, 'hello.txt.tmp'), 'updated after boot\n');
  renameSync(join(mountDir, 'hello.txt.tmp'), join(mountDir, 'hello.txt'));
  machine.bumpRootGeneration(mountDir);

  const output = await machine.exec(['node', '/case/guest.cjs'], {
    roots: {
      '/case': { hostPath: caseDir, readOnly: true },
      '/mounted': { hostPath: mountDir, readOnly: true },
    },
    timeoutMs: 30_000,
    check: true,
  });
  process.stdout.write(output.stdout);
} finally {
  await machine.close();
  rmSync(mountDir, { recursive: true, force: true });
}
console.log('PASS: host-mount-read');
