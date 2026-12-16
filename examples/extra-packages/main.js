import { fileURLToPath } from 'node:url';
import { LinuxMachine } from 'wasmdbox';
import { exampleImageOptions } from '../_helpers.js';

const caseDir = fileURLToPath(new URL('./', import.meta.url));
const machine = await LinuxMachine.boot({
  ...exampleImageOptions(['node24', 'python313-uv']),
  network: false,
});
try {
  const output = await machine.exec(['python3', '/case/guest.py'], {
    roots: { '/case': { hostPath: caseDir, readOnly: true } },
    timeoutMs: 30_000,
    check: true,
  });
  process.stdout.write(output.stdout);
} finally {
  await machine.close();
}
console.log('PASS: extra-packages');
