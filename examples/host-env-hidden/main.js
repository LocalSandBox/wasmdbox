import { fileURLToPath } from 'node:url';
import { LinuxMachine } from 'wasmdbox';
import { exampleImageOptions } from '../_helpers.js';

const caseDir = fileURLToPath(new URL('./', import.meta.url));
const prev = process.env.HOST_ONLY_EXAMPLE_SECRET;
process.env.HOST_ONLY_EXAMPLE_SECRET = 'do-not-leak';

const machine = await LinuxMachine.boot({ ...exampleImageOptions(), network: false });
try {
  const output = await machine.exec(['node', '/case/guest.cjs'], {
    roots: { '/case': { hostPath: caseDir, readOnly: true } },
    timeoutMs: 30_000,
    check: true,
  });
  process.stdout.write(output.stdout);
} finally {
  if (prev === undefined) delete process.env.HOST_ONLY_EXAMPLE_SECRET;
  else process.env.HOST_ONLY_EXAMPLE_SECRET = prev;
  await machine.close();
}
console.log('PASS: host-env-hidden');
