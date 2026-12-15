import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createReadStream, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const guestDir = resolve(root, 'guest');

const TARGETS = {
  base: {
    dockerfile: resolve(guestDir, 'Dockerfile.base'),
    context: guestDir,
    tag: 'wasmdbox-image-base:local',
    outputs: [
      { containerPath: '/out/base-debian.erofs', file: 'base-debian.erofs', kind: 'base' },
      { containerPath: '/out/kwdata-32g.kwsparse.gz', file: 'kwdata-32g.kwsparse.gz', kind: 'dataDiskTemplate' },
    ],
  },
  node24: {
    dockerfile: resolve(guestDir, 'packs/Dockerfile.node24'),
    context: resolve(guestDir, 'packs'),
    tag: 'wasmdbox-pack-node24:local',
    outputs: [{ containerPath: '/out/pack-node24.erofs', file: 'pack-node24.erofs', kind: 'pack', name: 'node24' }],
  },
  'python313-uv': {
    dockerfile: resolve(guestDir, 'packs/Dockerfile.python313-uv'),
    context: resolve(guestDir, 'packs'),
    tag: 'wasmdbox-pack-python313-uv:local',
    outputs: [{ containerPath: '/out/pack-python313-uv.erofs', file: 'pack-python313-uv.erofs', kind: 'pack', name: 'python313-uv' }],
  },
  git: {
    dockerfile: resolve(guestDir, 'packs/Dockerfile.git'),
    context: resolve(guestDir, 'packs'),
    tag: 'wasmdbox-pack-git:local',
    outputs: [{ containerPath: '/out/pack-git.erofs', file: 'pack-git.erofs', kind: 'pack', name: 'git' }],
  },
};

function parseArgs(argv) {
  let outDir = resolve(root, 'assets/distro');
  let baseUrl = '';
  const selected = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--out' && argv[i + 1]) {
      outDir = resolve(argv[++i]);
    } else if (arg === '--base-url' && argv[i + 1]) {
      baseUrl = argv[++i].replace(/\/+$/, '');
    } else if (arg === 'all') {
      selected.push(...Object.keys(TARGETS));
    } else if (Object.hasOwn(TARGETS, arg)) {
      selected.push(arg);
    } else {
      throw new Error(`Unknown argument "${arg}". Valid targets: all, ${Object.keys(TARGETS).join(', ')}`);
    }
  }
  const unique = [...new Set(selected.length ? selected : Object.keys(TARGETS))];
  return { outDir, baseUrl, targets: unique };
}

async function sha256File(filePath) {
  return new Promise((resolveHash, rejectHash) => {
    const hash = createHash('sha256');
    const stream = createReadStream(filePath);
    stream.on('data', chunk => hash.update(chunk));
    stream.on('error', rejectHash);
    stream.on('end', () => resolveHash(hash.digest('hex')));
  });
}

function buildTarget(targetName, outDir) {
  const spec = TARGETS[targetName];
  console.log(`\n=== Building target "${targetName}" (linux/arm64) ===`);
  execFileSync(
    'docker',
    ['build', '--platform', 'linux/arm64', '-f', spec.dockerfile, '-t', spec.tag, spec.context],
    { stdio: 'inherit' },
  );
  const containerId = execFileSync('docker', ['create', spec.tag], { encoding: 'utf8' }).trim();
  try {
    for (const out of spec.outputs) {
      const dest = join(outDir, out.file);
      execFileSync('docker', ['cp', `${containerId}:${out.containerPath}`, dest], { stdio: 'inherit' });
    }
  } finally {
    execFileSync('docker', ['rm', '-f', containerId], { stdio: 'ignore' });
  }
}

const { outDir, baseUrl, targets } = parseArgs(process.argv.slice(2));
mkdirSync(outDir, { recursive: true });

for (const target of targets) {
  buildTarget(target, outDir);
}

const manifestPath = join(outDir, 'images-manifest.json');
const existingManifest = existsSync(manifestPath)
  ? JSON.parse(readFileSync(manifestPath, 'utf8'))
  : { schemaVersion: 1, abiVersion: 'debian13-base-abi1', artifacts: {} };

const artifacts = { ...(existingManifest.artifacts ?? {}) };
for (const target of targets) {
  for (const out of TARGETS[target].outputs) {
    const fullPath = join(outDir, out.file);
    const bytes = statSync(fullPath).size;
    const sha256 = await sha256File(fullPath);
    artifacts[out.file] = {
      kind: out.kind,
      ...(out.name ? { name: out.name } : {}),
      file: out.file,
      bytes,
      sha256,
      ...(baseUrl ? { url: `${baseUrl}/${out.file}` } : {}),
    };
  }
}

const imagesManifest = {
  schemaVersion: 1,
  abiVersion: 'debian13-base-abi1',
  builtAt: new Date().toISOString(),
  artifacts,
};
writeFileSync(manifestPath, JSON.stringify(imagesManifest, null, 2) + '\n');
console.log(`\nWrote ${manifestPath}:`);
console.log(JSON.stringify(imagesManifest, null, 2));

// Keep assets/distro-manifest.json synchronized when building base into the default assets/distro dir.
if (targets.includes('base') && outDir === resolve(root, 'assets/distro')) {
  const baseInfo = artifacts['base-debian.erofs'];
  const kwInfo = artifacts['kwdata-32g.kwsparse.gz'];
  const distroManifest = {
    schemaVersion: 1,
    abiVersion: 'debian13-base-abi1',
    distro: {
      name: 'wasmdboxdebian',
      file: 'distro/base-debian.erofs',
      size: baseInfo.bytes,
      sha256: baseInfo.sha256,
    },
    dataDiskTemplate: {
      file: 'distro/kwdata-32g.kwsparse.gz',
      virtualSizeBytes: 32 * 1024 * 1024 * 1024,
      compressedSize: kwInfo.bytes,
      sha256: kwInfo.sha256,
    },
  };
  writeFileSync(resolve(root, 'assets/distro-manifest.json'), JSON.stringify(distroManifest, null, 2) + '\n');
}
