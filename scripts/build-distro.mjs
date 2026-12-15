import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const guestDir = resolve(root, 'guest');
const outDir = resolve(root, 'assets/distro');
mkdirSync(outDir, { recursive: true });

const tag = 'wasmdbox-distro-packager:local';
console.log('Building seawork-debian.erofs and 32GiB sparse kwdata template via Docker (arm64)...');
execFileSync('docker', ['build', '--platform', 'linux/arm64', '-f', resolve(guestDir, 'Dockerfile.distro'), '-t', tag, guestDir], {
  stdio: 'inherit',
});

const containerId = execFileSync('docker', ['create', tag], { encoding: 'utf8' }).trim();
try {
  execFileSync('docker', ['cp', `${containerId}:/out/seawork-debian.erofs`, resolve(outDir, 'seawork-debian.erofs')], { stdio: 'inherit' });
  execFileSync('docker', ['cp', `${containerId}:/out/kwdata-32g.kwsparse.gz`, resolve(outDir, 'kwdata-32g.kwsparse.gz')], { stdio: 'inherit' });
} finally {
  execFileSync('docker', ['rm', '-f', containerId], { stdio: 'ignore' });
}

function hashFile(filePath) {
  const hash = createHash('sha256');
  hash.update(readFileSync(filePath));
  return hash.digest('hex');
}

const erofsPath = resolve(outDir, 'seawork-debian.erofs');
const kwdataPath = resolve(outDir, 'kwdata-32g.kwsparse.gz');
const manifest = {
  schemaVersion: 1,
  abiVersion: 'debian13-abi1',
  distro: {
    name: 'seaworkdebian',
    file: 'distro/seawork-debian.erofs',
    size: statSync(erofsPath).size,
    sha256: hashFile(erofsPath),
  },
  dataDiskTemplate: {
    file: 'distro/kwdata-32g.kwsparse.gz',
    virtualSizeBytes: 32 * 1024 * 1024 * 1024,
    compressedSize: statSync(kwdataPath).size,
    sha256: hashFile(kwdataPath),
  },
};

writeFileSync(resolve(root, 'assets/distro-manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
console.log('Built distro assets:', JSON.stringify(manifest, null, 2));
