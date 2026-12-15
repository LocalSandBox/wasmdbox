import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, copyFile, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const npm = process.env.npm_execpath ?? join(dirname(process.execPath), '../lib/node_modules/npm/bin/npm-cli.js');
const temporary = await mkdtemp(join(tmpdir(), 'wasmdbox-package-'));
const consumer = join(temporary, 'consumer');
const permissions = [];

const baseDistro = join(root, 'assets/distro/base-debian.erofs');
const legacyDistro = join(root, 'assets/distro/wasmdbox-debian.erofs');
const nodePack = join(root, 'assets/distro/pack-node24.erofs');
const testDistro = existsSync(baseDistro) ? baseDistro : legacyDistro;
assert.ok(existsSync(testDistro), 'Missing base-debian.erofs or wasmdbox-debian.erofs in assets/distro; run npm run images:build first');

try {
  const packed = JSON.parse(await run(npm, ['pack', '--ignore-scripts', '--json', '--pack-destination', temporary], root));
  assert.equal(packed.length, 1);
  const archive = join(temporary, packed[0].filename);
  const included = new Set(packed[0].files.map(file => file.path));

  for (const required of [
    'LICENSE',
    'dist/index.js',
    'dist/index.d.ts',
    'dist/machine.js',
    'dist/internal/guarded-host-fs.js',
    'dist/internal/readonly-file-fs.js',
    'dist/internal/net-backend.js',
    'dist/internal/disk-lock.js',
    'assets/distro-manifest.json',
    'assets/distro/kwdata-32g.kwsparse.gz',
    'assets/NOTICE.md',
  ]) {
    assert.ok(included.has(required), `missing package file: ${required}`);
  }
  assert.ok(![...included].some(path => path.startsWith('node_modules/')));
  assert.ok(![...included].some(path => path.endsWith('.webc')));
  assert.ok(![...included].some(path => path.endsWith('.erofs')), 'published npm tarball must not bundle large .erofs images');

  await mkdir(consumer, { recursive: true });
  await writeFile(join(consumer, 'package.json'), JSON.stringify({
    name: 'wasmdbox-external-consumer',
    private: true,
    type: 'module',
  }));
  await writeFile(join(consumer, 'consumer.ts'), [
    "import { LinuxMachine, MachineError, CommandError, type ToolPackMount } from 'wasmdbox';",
    'export async function check(distroPath: string, dataDiskPath: string, packs?: ToolPackMount[]): Promise<number> {',
    '  const vm = await LinuxMachine.boot({ image: { distroPath }, dataDisk: { path: dataDiskPath }, packs });',
    '  const res = await vm.exec(["echo", "ok"]);',
    '  await vm.close();',
    '  if (res.exitCode !== 0) throw new CommandError("NON_ZERO_EXIT", "failed");',
    '  return res.exitCode;',
    '}',
    'export { MachineError };',
    '',
  ].join('\n'));
  await writeFile(join(consumer, 'main.mjs'), [
    "import assert from 'node:assert/strict';",
    "import { join } from 'node:path';",
    "import { LinuxMachine } from 'wasmdbox';",
    'const packs = process.env.WASMDBOX_TEST_NODE_PACK ? [{ name: "node24", path: process.env.WASMDBOX_TEST_NODE_PACK }] : [];',
    'const vm = await LinuxMachine.boot({',
    '  image: { distroPath: process.env.WASMDBOX_TEST_DISTRO },',
    '  dataDisk: { path: join(process.env.WASMDBOX_TEST_TMP, "kwdata.img") },',
    '  packs,',
    '});',
    'const r = await vm.exec(["bash", "-lc", "node -v && echo consumer-ok"]);',
    'assert.equal(r.exitCode, 0, r.stderr);',
    'assert.match(r.stdout, /v24\\./);',
    'assert.match(r.stdout, /consumer-ok/);',
    'await vm.close();',
    'console.log("EXTERNAL_CONSUMER_PASS");',
    '',
  ].join('\n'));

  const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  const deps = [
    archive,
    `typescript@${manifest.devDependencies.typescript}`,
    `@types/node@${manifest.devDependencies['@types/node']}`,
  ];
  await run(npm, ['install', '--ignore-scripts', '--prefer-offline', '--no-audit', '--no-fund', ...deps], consumer);
  await run(join(consumer, 'node_modules/typescript/bin/tsc'), [
    '--noEmit', '--strict', '--target', 'ES2023', '--module', 'NodeNext', '--moduleResolution', 'NodeNext', 'consumer.ts',
  ], consumer);

  await makeReadOnly(join(consumer, 'node_modules/wasmdbox'));
  const out = await run(join(consumer, 'main.mjs'), [], consumer, {
    WASMDBOX_TEST_DISTRO: testDistro,
    ...(existsSync(baseDistro) && existsSync(nodePack) ? { WASMDBOX_TEST_NODE_PACK: nodePack } : {}),
    WASMDBOX_TEST_TMP: temporary,
  });
  assert.match(out, /EXTERNAL_CONSUMER_PASS/);

  const archiveBytes = await readFile(archive);
  const integrity = `sha512-${createHash('sha512').update(archiveBytes).digest('base64')}`;
  const artifactDirectory = join(root, '.artifacts/npm');
  await rm(artifactDirectory, { recursive: true, force: true });
  await mkdir(artifactDirectory, { recursive: true });
  await copyFile(archive, join(artifactDirectory, packed[0].filename));
  await writeFile(
    join(root, '.artifacts/package-verification.json'),
    JSON.stringify({
      version: manifest.version,
      tarball: packed[0].filename,
      bytes: archiveBytes.byteLength,
      integrity,
      files: included.size,
    }, null, 2) + '\n',
  );
  console.log(`PASS: npm pack (${(archiveBytes.byteLength / 1024).toFixed(1)} KiB, ${included.size} files) -> outside-repository install --ignore-scripts -> ${join(artifactDirectory, packed[0].filename)}`);
} finally {
  for (const [path, mode] of permissions.reverse()) await chmod(path, mode).catch(() => {});
  await rm(temporary, { recursive: true, force: true });
}

function run(script, args, cwd, extraEnv = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script, ...args], {
      cwd,
      env: { ...process.env, ...extraEnv },
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 240_000,
    });
    const stdout = [];
    const stderr = [];
    child.stdout.on('data', chunk => stdout.push(chunk));
    child.stderr.on('data', chunk => stderr.push(chunk));
    child.once('error', reject);
    child.once('exit', (code, signal) => {
      const output = Buffer.concat(stdout).toString();
      if (code === 0) resolve(output);
      else reject(new Error(`${script} failed (${signal ?? code})\n${output}${Buffer.concat(stderr).toString()}`));
    });
  });
}

async function makeReadOnly(path) {
  const metadata = await stat(path);
  if (metadata.isDirectory()) {
    for (const entry of await readdir(path, { withFileTypes: true })) {
      assert.equal(entry.isSymbolicLink(), false, 'the published package must not contain symlinks');
      await makeReadOnly(join(path, entry.name));
    }
  }
  const mode = metadata.mode & 0o777;
  permissions.push([path, mode]);
  await chmod(path, mode & ~0o222);
}
