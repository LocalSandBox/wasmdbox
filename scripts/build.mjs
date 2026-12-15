import { spawn } from 'node:child_process';
import { rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const [major, minor] = process.versions.node.split('.').map(Number);
if (major < 24 || (major === 24 && minor < 20)) {
  throw new Error(`wasmdbox v2 requires Node.js >= 24.20 (found ${process.versions.node})`);
}

await rm(join(projectRoot, 'dist'), { recursive: true, force: true });
await new Promise((resolvePromise, reject) => {
  const child = spawn(
    process.execPath,
    [join(projectRoot, 'node_modules/typescript/bin/tsc'), '-p', 'tsconfig.json'],
    { cwd: projectRoot, stdio: 'inherit' },
  );
  child.once('error', reject);
  child.once('exit', (code, signal) =>
    code === 0 ? resolvePromise() : reject(new Error(`TypeScript build failed (${signal ?? code})`)),
  );
});

console.log('Built wasmdbox v2 (unkernel resident Linux machine runtime)');
