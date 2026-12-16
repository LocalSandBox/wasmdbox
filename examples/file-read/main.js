import { fileURLToPath } from 'node:url';
import { LinuxMachine } from 'wasmdbox';
import { exampleImageOptions } from '../_helpers.js';

const caseDir = fileURLToPath(new URL('./', import.meta.url));
const fixturesDir = fileURLToPath(new URL('./fixtures', import.meta.url));

const machine = await LinuxMachine.boot({ ...exampleImageOptions(), network: false });
try {
  const output = await machine.exec(['node', '/case/guest.cjs'], {
    roots: {
      '/case': { hostPath: caseDir, readOnly: true },
      '/workspace': { hostPath: fixturesDir, readOnly: true },
    },
    timeoutMs: 30_000,
    check: true,
  });
  process.stdout.write(output.stdout);
} finally {
  await machine.close();
}
console.log('PASS: file-read');
