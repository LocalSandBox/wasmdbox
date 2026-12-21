import { fileURLToPath } from 'node:url';
import { LinuxMachine } from 'wasmdbox';
import { exampleImageOptions } from '../_helpers.js';

const caseDir = fileURLToPath(new URL('./', import.meta.url));
const machine = await LinuxMachine.boot({ ...exampleImageOptions(), network: false });
try {
  const output = await machine.exec(['node', '/case/guest.cjs'], {
    roots: {
      '/case': { type: 'host', hostPath: caseDir },
      '/workspace': { type: 'host', hostPath: caseDir },
    },
    timeoutMs: 30_000,
    check: true,
  });
  process.stdout.write(output.stdout);
} finally {
  await machine.close();
}
console.log('PASS: work-parent-path-denied');
