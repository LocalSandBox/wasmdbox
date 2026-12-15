import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  copyFileSync,
  createReadStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';

/**
 * Physically merge multiple independent EROFS tool packs into a single read-only EROFS image.
 * Runs natively on Linux when `fsck.erofs` + `mkfs.erofs` are installed (e.g. GitHub Actions),
 * and falls back to Docker (`debian:trixie-slim`) on macOS/hosts without erofs-utils.
 *
 * Usage:
 *   node scripts/merge-erofs.mjs --out merged.erofs [--label wasmdboxtools] <pack1.erofs> <pack2.erofs> ...
 */
function parseArgs(argv) {
  let outFile = '';
  let label = 'wasmdboxtools';
  let allowOverwrite = false;
  const inputs = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--out' && argv[i + 1]) {
      outFile = resolve(argv[++i]);
    } else if (arg === '--label' && argv[i + 1]) {
      label = argv[++i];
    } else if (arg === '--allow-overwrite') {
      allowOverwrite = true;
    } else if (!arg.startsWith('-')) {
      inputs.push(resolve(arg));
    } else {
      throw new Error(`Unknown flag: ${arg}`);
    }
  }
  if (!outFile) throw new Error('Missing required --out <output.erofs>');
  if (inputs.length < 1) throw new Error('Provide at least one input .erofs file');
  if (Buffer.byteLength(label, 'utf8') > 15) {
    throw new Error(`EROFS volume label must be <= 15 bytes (got "${label}")`);
  }
  for (const input of inputs) {
    if (!existsSync(input)) throw new Error(`Input EROFS not found: ${input}`);
  }
  return { outFile, label, allowOverwrite, inputs };
}

function hasNativeErofsTools() {
  if (process.platform !== 'linux') return false;
  return (
    spawnSync('which', ['fsck.erofs'], { stdio: 'ignore' }).status === 0 &&
    spawnSync('which', ['mkfs.erofs'], { stdio: 'ignore' }).status === 0
  );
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

const { outFile, label, allowOverwrite, inputs } = parseArgs(process.argv.slice(2));
mkdirSync(dirname(outFile), { recursive: true });

const workDir = mkdtempSync(join(tmpdir(), 'wasmdbox-merge-erofs-'));
try {
  const inputsDir = join(workDir, 'in');
  const outDir = join(workDir, 'out');
  mkdirSync(inputsDir, { recursive: true });
  mkdirSync(outDir, { recursive: true });

  const stagedNames = [];
  for (let i = 0; i < inputs.length; i++) {
    const staged = `${String(i).padStart(2, '0')}-${basename(inputs[i])}`;
    copyFileSync(inputs[i], join(inputsDir, staged));
    stagedNames.push(staged);
  }

  const mergeShellScript = [
    'set -euo pipefail',
    'IN_DIR="$1"',
    'OUT_FILE="$2"',
    'LABEL="$3"',
    'ALLOW_OVERWRITE="$4"',
    'shift 4',
    'MERGED="/tmp/merged-root"',
    'rm -rf "$MERGED" /tmp/packs-meta && mkdir -p "$MERGED" /tmp/packs-meta',
    'idx=0',
    'for fname in "$@"; do',
    '  tmp="/tmp/extract-$idx"',
    '  rm -rf "$tmp" && mkdir -p "$tmp"',
    '  fsck.erofs --extract="$tmp" "$IN_DIR/$fname"',
    '  if [ -f "$tmp/pack.json" ]; then',
    '    cp "$tmp/pack.json" "/tmp/packs-meta/$idx.json"',
    '    rm -f "$tmp/pack.json"',
    '  fi',
    '  if [ "$ALLOW_OVERWRITE" != "1" ] && [ -d "$tmp/bin" ] && [ -d "$MERGED/bin" ]; then',
    '    for b in "$tmp/bin"/*; do',
    '      [ -e "$b" ] || continue',
    '      base="$(basename "$b")"',
    '      if [ -e "$MERGED/bin/$base" ]; then',
    '        echo "ERROR: Conflicting bin/$base while merging $fname" >&2',
    '        exit 1',
    '      fi',
    '    done',
    '  fi',
    '  cp -a "$tmp"/. "$MERGED"/',
    '  rm -rf "$tmp"',
    '  idx=$((idx + 1))',
    'done',
    'if ls /tmp/packs-meta/*.json >/dev/null 2>&1; then',
    '  { printf "["; first=1; for m in /tmp/packs-meta/*.json; do [ "$first" = 1 ] && first=0 || printf ","; cat "$m"; done; printf "]\\n"; } > "$MERGED/packs.json"',
    'fi',
    'mkfs.erofs -L "$LABEL" -zlz4hc -T 0 --all-root "$OUT_FILE" "$MERGED"',
  ].join('\n');

  const tmpOut = join(outDir, 'merged.erofs');
  if (hasNativeErofsTools()) {
    execFileSync(
      'bash',
      ['-c', mergeShellScript, 'merge-erofs', inputsDir, tmpOut, label, allowOverwrite ? '1' : '0', ...stagedNames],
      { stdio: 'inherit' },
    );
  } else {
    const dockerScript = [
      'set -euo pipefail',
      'if ! command -v mkfs.erofs >/dev/null 2>&1; then',
      '  DEBIAN_FRONTEND=noninteractive apt-get update -qq >/dev/null',
      '  DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends erofs-utils >/dev/null',
      'fi',
      mergeShellScript,
    ].join('\n');
    execFileSync(
      'docker',
      [
        'run',
        '--rm',
        '--platform',
        'linux/arm64',
        '-v',
        `${inputsDir}:/work/in:ro`,
        '-v',
        `${outDir}:/work/out`,
        'debian:trixie-slim',
        'bash',
        '-c',
        dockerScript,
        'merge-erofs',
        '/work/in',
        '/work/out/merged.erofs',
        label,
        allowOverwrite ? '1' : '0',
        ...stagedNames,
      ],
      { stdio: 'inherit' },
    );
  }

  copyFileSync(tmpOut, outFile);
  const bytes = statSync(outFile).size;
  const sha256 = await sha256File(outFile);
  console.log(JSON.stringify({ file: outFile, label, inputs: inputs.map(p => basename(p)), bytes, sha256 }, null, 2));
} finally {
  rmSync(workDir, { recursive: true, force: true });
}
