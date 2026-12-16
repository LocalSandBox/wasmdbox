import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { LinuxMachine } from 'wasmdbox';
import { exampleImageOptions } from '../_helpers.js';

const caseDir = fileURLToPath(new URL('./', import.meta.url));
const distroDir = fileURLToPath(new URL('../../assets/distro/', import.meta.url));
const nodePack = distroDir + 'pack-node24.erofs';
const gitPack = distroDir + 'pack-git.erofs';
assert.ok(existsSync(nodePack), `Missing ${nodePack}; run "npm run images:build -- all" first`);
assert.ok(existsSync(gitPack), `Missing ${gitPack}; run "npm run images:build -- all" first`);

const machine = await LinuxMachine.boot({ ...exampleImageOptions(['node24']), network: false });
try {
  await machine.mountPack({ name: 'ovl-node', path: nodePack, overlayTarget: '/opt/wasmdbox' });
  await machine.mountPack({ name: 'ovl-git', path: gitPack, overlayTarget: '/opt/wasmdbox' });
  const output = await machine.exec(['node', '/case/guest.cjs'], {
    roots: { '/case': { hostPath: caseDir, readOnly: true } },
    timeoutMs: 30_000,
    check: true,
  });
  process.stdout.write(output.stdout);
} finally {
  await machine.close();
}
console.log('PASS: tool-packs');
