import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import https from 'node:https';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import selfsigned from 'selfsigned';
import { CommandError, LinuxMachine, MachineError } from '../dist/index.js';

const ROOT_DIR = fileURLToPath(new URL('../', import.meta.url));
const BASE_DISTRO_PATH = join(ROOT_DIR, 'assets/distro/base-debian.erofs');
const LEGACY_DISTRO_PATH = join(ROOT_DIR, 'assets/distro/wasmdbox-debian.erofs');
const USE_SPLIT = fs.existsSync(BASE_DISTRO_PATH);
const DISTRO_PATH = USE_SPLIT ? BASE_DISTRO_PATH : LEGACY_DISTRO_PATH;
const PACKS = USE_SPLIT
  ? [
      { name: 'node24', path: join(ROOT_DIR, 'assets/distro/pack-node24.erofs') },
      { name: 'python313-uv', path: join(ROOT_DIR, 'assets/distro/pack-python313-uv.erofs') },
      { name: 'git', path: join(ROOT_DIR, 'assets/distro/pack-git.erofs') },
    ].filter(p => fs.existsSync(p.path))
  : [];

async function startHttpsFixture(domains, handler) {
  const cert = await selfsigned.generate(
    [{ name: 'commonName', value: domains[0] }],
    {
      keySize: 2048,
      algorithm: 'sha256',
      extensions: [
        {
          name: 'subjectAltName',
          altNames: [
            ...domains.map(value => ({ type: 2, value })),
            { type: 7, ip: '127.0.0.1' },
          ],
        },
      ],
    },
  );
  const requests = [];
  let connections = 0;
  const server = https.createServer({ key: cert.private, cert: cert.cert }, (req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const record = {
        method: req.method,
        url: req.url,
        headers: { ...req.headers },
        body: Buffer.concat(chunks).toString('utf8'),
      };
      requests.push(record);
      handler(record, res);
    });
  });
  server.on('connection', () => {
    connections++;
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    port,
    caPem: cert.cert,
    requests,
    get connections() {
      return connections;
    },
    close: () => new Promise(resolve => server.close(resolve)),
  };
}

async function startTcpTrap(host) {
  let connections = 0;
  const server = net.createServer(socket => {
    connections++;
    socket.destroy();
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, host, () => {
      server.off('error', reject);
      resolve();
    });
  });
  const { port } = server.address();
  return {
    port,
    get connections() {
      return connections;
    },
    close: () => new Promise(resolve => server.close(resolve)),
  };
}

test('v2 example scenario parity suite (filesystem, isolation, networking, secrets, streaming)', { timeout: 240_000 }, async (t) => {
  assert.ok(fs.existsSync(DISTRO_PATH), `Missing distro EROFS at ${DISTRO_PATH}`);

  const tempRoot = mkdtempSync(join(tmpdir(), 'wasmdbox-scenarios-'));
  const hostSecretFile = join(tempRoot, 'host-only-secret.txt');
  writeFileSync(hostSecretFile, 'TOP_SECRET_HOST_ONLY');

  const wsRead = join(tempRoot, 'ws-read');
  const wsMountRo = join(tempRoot, 'ws-ro');
  const wsMountRw = join(tempRoot, 'ws-rw');
  const wsApp = join(tempRoot, 'ws-app');
  const wsSymlink = join(tempRoot, 'ws-symlink');
  const wsSnapOrig = join(tempRoot, 'ws-snap-orig');
  const wsSnapCopy = join(tempRoot, 'ws-snap-copy');
  for (const d of [wsRead, wsMountRo, wsMountRw, wsApp, wsSymlink, wsSnapOrig, wsSnapCopy]) {
    mkdirSync(d, { recursive: true });
  }
  writeFileSync(join(wsRead, 'visible.txt'), 'hello from mounted workspace\n');
  writeFileSync(join(wsMountRo, 'hello.txt'), 'initial-ro');
  writeFileSync(join(wsMountRw, 'hello.txt'), 'initial-rw');
  writeFileSync(join(wsApp, 'entry.txt'), 'app-file');
  writeFileSync(join(wsSymlink, 'normal.txt'), 'ok');
  symlinkSync(hostSecretFile, join(wsSymlink, 'outside-link'));
  writeFileSync(join(wsSnapOrig, 'hello.txt'), 'original-fixture');
  copyFileSync(join(wsSnapOrig, 'hello.txt'), join(wsSnapCopy, 'hello.txt'));

  // Set a host-only secret env var to verify guest does not inherit host process.env
  const prevHostEnv = process.env.WASMDBOX_HOST_ONLY_SECRET;
  process.env.WASMDBOX_HOST_ONLY_SECRET = 'MUST_NOT_LEAK_TO_GUEST';

  // Local HTTPS fixtures for allowlisted, cross-domain, denied, and redirect scenarios
  const deniedFixture = await startHttpsFixture(
    ['denied.local.test', 'api.local.test.evil.test'],
    (_req, res) => {
      res.writeHead(200);
      res.end('SHOULD_NEVER_BE_REACHED');
    },
  );
  const apiFixture = await startHttpsFixture(['api.local.test', 'docs.local.test'], (req, res) => {
    if (req.url === '/redirect-to-denied') {
      res.writeHead(302, {
        location: `https://denied.local.test:${deniedFixture.port}/escaped`,
        connection: 'close',
      });
      res.end();
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json', connection: 'close' });
    res.end(
      JSON.stringify({
        url: req.url,
        host: req.headers.host ?? null,
        authorization: req.headers.authorization ?? null,
        apiRoute: req.headers['x-api-route'] ?? null,
        docsRoute: req.headers['x-docs-route'] ?? null,
        body: req.body,
      }),
    );
  });

  const ipv4Trap = await startTcpTrap('127.0.0.1');
  let ipv6Trap = null;
  try {
    ipv6Trap = await startTcpTrap('::1');
  } catch {
    // Host without IPv6 loopback enabled.
  }

  let netMachine;
  let offlineMachine;
  try {
    netMachine = await LinuxMachine.boot({
      image: { distroPath: DISTRO_PATH },
      dataDisk: { path: join(tempRoot, 'kwdata-net.img') },
      packs: PACKS,
      network: {
        allow: ['api.local.test', 'docs.local.test'],
        dns: {
          'api.local.test': ['127.0.0.1'],
          'docs.local.test': ['127.0.0.1'],
          'denied.local.test': ['127.0.0.1'],
          'api.local.test.evil.test': ['127.0.0.1'],
        },
        caCerts: [apiFixture.caPem, deniedFixture.caPem],
      },
    });

    offlineMachine = await LinuxMachine.boot({
      image: { distroPath: DISTRO_PATH },
      dataDisk: { path: join(tempRoot, 'kwdata-offline.img') },
      packs: PACKS,
      network: false,
    });

    // --- Filesystem & Isolation Scenarios ---

    await t.test('file-read & file-write: read mounted file and write isolated guest temp file', async () => {
      const r1 = await netMachine.exec(['cat', '/workspace/visible.txt'], {
        roots: { '/workspace': { hostPath: wsRead, readOnly: true } },
      });
      assert.equal(r1.exitCode, 0, r1.stderr);
      assert.equal(r1.stdout, 'hello from mounted workspace\n');

      const r2 = await netMachine.exec(
        ['bash', '-lc', 'printf "ephemeral" > /tmp/guest.txt && cat /tmp/guest.txt'],
        { roots: { '/workspace': { hostPath: wsRead, readOnly: true } } },
      );
      assert.equal(r2.exitCode, 0, r2.stderr);
      assert.equal(r2.stdout, 'ephemeral');
      assert.equal(fs.existsSync(join(wsRead, 'guest.txt')), false);
    });

    await t.test('host-path-denied, work-parent-path-denied & app-parent-path-denied', async () => {
      const res = await netMachine.exec(
        [
          'node',
          '-e',
          `
const fs = require('node:fs');
const hostPath = ${JSON.stringify(hostSecretFile)};
const checks = [
  ['host', hostPath],
  ['workParent', '/workspace/../host-only-secret.txt'],
  ['appParent', '/app/../host-only-secret.txt'],
];
for (const [label, p] of checks) {
  try {
    fs.readFileSync(p, 'utf8');
    console.log(label + ':LEAK');
    process.exit(1);
  } catch (e) {
    console.log(label + ':DENIED:' + e.code);
  }
}
`,
        ],
        {
          roots: {
            '/workspace': { hostPath: wsRead, readOnly: true },
            '/app': { hostPath: wsApp, readOnly: true },
          },
        },
      );
      assert.equal(res.exitCode, 0, res.stderr);
      assert.match(res.stdout, /host:DENIED:ENOENT/);
      assert.match(res.stdout, /workParent:DENIED:ENOENT/);
      assert.match(res.stdout, /appParent:DENIED:ENOENT/);
    });

    await t.test('symlink-denied: host escape symlinks hidden and guest symlink creation blocked on host mounts', async () => {
      const res = await netMachine.exec(
        [
          'node',
          '-e',
          `
const fs = require('node:fs');
const list = fs.readdirSync('/workspace');
if (list.includes('outside-link')) throw new Error('outside-link should be omitted');
let readBlocked = false;
try { fs.readFileSync('/workspace/outside-link', 'utf8'); } catch { readBlocked = true; }
let createBlocked = false;
try { fs.symlinkSync('/etc/passwd', '/workspace/evil-link'); } catch { createBlocked = true; }
console.log(JSON.stringify({ list, readBlocked, createBlocked }));
`,
        ],
        { roots: { '/workspace': { hostPath: wsSymlink, readOnly: false } } },
      );
      assert.equal(res.exitCode, 0, res.stderr);
      const parsed = JSON.parse(res.stdout.trim());
      assert.deepEqual(parsed, { list: ['normal.txt'], readBlocked: true, createBlocked: true });
      assert.ok((res.hostEntriesOmitted ?? 0) >= 1);
    });

    await t.test('host-env-hidden: host process.env secrets are never inherited by guest', async () => {
      const res = await netMachine.exec(['node', '-e', 'console.log(String(process.env.WASMDBOX_HOST_ONLY_SECRET))']);
      assert.equal(res.exitCode, 0, res.stderr);
      assert.equal(res.stdout.trim(), 'undefined');
    });

    await t.test('directory-snapshot, host-mount-read & host-mount-write', async () => {
      // directory-snapshot: edits to a copied directory leave original untouched
      const snapRes = await netMachine.exec(
        ['bash', '-lc', 'printf "edited-copy" > /workspace/hello.txt && cat /workspace/hello.txt'],
        { roots: { '/workspace': { hostPath: wsSnapCopy, readOnly: false } } },
      );
      assert.equal(snapRes.exitCode, 0, snapRes.stderr);
      assert.equal(readFileSync(join(wsSnapCopy, 'hello.txt'), 'utf8'), 'edited-copy');
      assert.equal(readFileSync(join(wsSnapOrig, 'hello.txt'), 'utf8'), 'original-fixture');

      // host-mount-read: sees host updates after bumpRootGeneration and denies guest writes
      const tmpRo = join(wsMountRo, 'hello.txt.tmp');
      writeFileSync(tmpRo, 'updated-from-host');
      renameSync(tmpRo, join(wsMountRo, 'hello.txt'));
      netMachine.bumpRootGeneration(wsMountRo);

      const roRes = await netMachine.exec(
        ['bash', '-lc', 'cat /mounted/hello.txt; echo ""; (echo fail > /mounted/new.txt 2>/dev/null && echo RW_BUG || echo RO_DENIED)'],
        { roots: { '/mounted': { hostPath: wsMountRo, readOnly: true } } },
      );
      assert.equal(roRes.exitCode, 0, roRes.stderr);
      assert.match(roRes.stdout, /updated-from-host/);
      assert.match(roRes.stdout, /RO_DENIED/);

      // host-mount-write: persists edits, new files, renames, and binary bytes
      const rwRes = await netMachine.exec(
        [
          'node',
          '-e',
          `
const fs = require('node:fs');
fs.writeFileSync('/mounted/hello.txt', 'edited-by-guest');
fs.writeFileSync('/mounted/tmp.txt', 'renamed-content');
fs.renameSync('/mounted/tmp.txt', '/mounted/final.txt');
fs.writeFileSync('/mounted/raw.bin', Buffer.from([0, 1, 2, 255]));
`,
        ],
        { roots: { '/mounted': { hostPath: wsMountRw, readOnly: false } } },
      );
      assert.equal(rwRes.exitCode, 0, rwRes.stderr);
      assert.equal(readFileSync(join(wsMountRw, 'hello.txt'), 'utf8'), 'edited-by-guest');
      assert.equal(readFileSync(join(wsMountRw, 'final.txt'), 'utf8'), 'renamed-content');
      assert.deepEqual(readFileSync(join(wsMountRw, 'raw.bin')), Buffer.from([0, 1, 2, 255]));
    });

    // --- Offline TCP Denial Scenarios ---

    await t.test('tcp-loopback-denied, tcp-ipv6-denied & tcp-public-denied when network is disabled', async () => {
      const targets = [
        ['loopback4', '127.0.0.1', ipv4Trap.port],
        ['public', '93.184.216.34', 80],
        ...(ipv6Trap ? [['loopback6', '::1', ipv6Trap.port]] : []),
      ];
      const res = await offlineMachine.exec([
        'node',
        '-e',
        `
const net = require('node:net');
const targets = ${JSON.stringify(targets)};
Promise.all(targets.map(([name, host, port]) => new Promise(resolve => {
  const s = net.connect({ host, port, timeout: 1500 });
  s.once('connect', () => { s.destroy(); resolve(name + ':LEAK'); });
  s.once('error', e => resolve(name + ':DENIED:' + e.code));
  s.once('timeout', () => { s.destroy(); resolve(name + ':TIMEOUT'); });
}))).then(out => console.log(out.join('\\n')));
`,
      ]);
      assert.equal(res.exitCode, 0, res.stderr);
      assert.match(res.stdout, /loopback4:DENIED/);
      assert.match(res.stdout, /public:DENIED/);
      if (ipv6Trap) {
        assert.match(res.stdout, /loopback6:DENIED/);
        assert.equal(ipv6Trap.connections, 0, 'IPv6 loopback listener must receive zero connections');
      }
      assert.equal(ipv4Trap.connections, 0, 'IPv4 loopback listener must receive zero connections');
    });

    // --- Scoped Networking & Secret Substitution Scenarios ---

    await t.test('api-authorization, api-route-header, docs-no-authorization, docs-route-header & secret-substitution', async () => {
      const apiLease = netMachine.grantCredentials({
        API_KEY: { hosts: ['api.local.test'], ports: [apiFixture.port], value: 'REAL_API_KEY_999' },
        API_ROUTE: { hosts: ['api.local.test'], ports: [apiFixture.port], value: 'api-route-secret' },
      });
      const docsLease = netMachine.grantCredentials({
        DOCS_ROUTE: { hosts: ['docs.local.test'], ports: [apiFixture.port], value: 'docs-route-secret' },
      });
      try {
        const res = await netMachine.exec(
          [
            'node',
            '-e',
            `
async function run() {
  const apiUrl = 'https://api.local.test:${apiFixture.port}/v1/items?k=' + process.env.API_KEY;
  const rApi = await fetch(apiUrl, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + process.env.API_KEY,
      'X-Api-Route': process.env.API_ROUTE,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ key: process.env.API_KEY }),
  }).then(r => r.json());

  const docsUrl = 'https://docs.local.test:${apiFixture.port}/guide';
  const rDocs = await fetch(docsUrl, {
    headers: {
      Authorization: 'Bearer ' + process.env.API_KEY,
      'X-Docs-Route': process.env.DOCS_ROUTE,
    },
  }).then(r => r.json());

  console.log(JSON.stringify({ rApi, rDocs }));
}
run().catch(e => { console.error(e); process.exit(1); });
`,
          ],
          { credentialLeases: [apiLease, docsLease] },
        );
        assert.equal(res.exitCode, 0, res.stderr);
        const { rApi, rDocs } = JSON.parse(res.stdout.trim());

        // api-authorization + api-route-header + secret-substitution (URL, header, JSON body)
        assert.equal(rApi.authorization, 'Bearer REAL_API_KEY_999');
        assert.equal(rApi.apiRoute, 'api-route-secret');
        assert.equal(rApi.url, '/v1/items?k=REAL_API_KEY_999');
        assert.equal(JSON.parse(rApi.body).key, 'REAL_API_KEY_999');

        // docs-no-authorization + docs-route-header
        assert.equal(rDocs.authorization, `Bearer ${apiLease.env.API_KEY}`);
        assert.equal(rDocs.docsRoute, 'docs-route-secret');
      } finally {
        apiLease.revoke();
        docsLease.revoke();
      }
    });

    await t.test('domain-denied, domain-suffix-denied, redirect-denied & host-header-denied', async () => {
      const deniedBefore = deniedFixture.connections;
      const apiReqsBefore = apiFixture.requests.length;
      const lease = netMachine.grantCredentials({
        API_KEY: { hosts: ['api.local.test'], ports: [apiFixture.port], value: 'HOST_HDR_TEST_SECRET' },
      });
      try {
        // 1. domain-denied + domain-suffix-denied + redirect-denied
        const res = await netMachine.exec(
          [
            'node',
            '-e',
            `
async function check(label, url) {
  try {
    await fetch(url, { redirect: 'follow' });
    console.log(label + ':LEAK');
    process.exit(1);
  } catch {
    console.log(label + ':DENIED');
  }
}
(async () => {
  await check('domain', 'https://denied.local.test:${deniedFixture.port}/');
  await check('suffix', 'https://api.local.test.evil.test:${deniedFixture.port}/');
  await check('redirect', 'https://api.local.test:${apiFixture.port}/redirect-to-denied');
})();
`,
          ],
          { credentialLeases: [lease] },
        );
        assert.equal(res.exitCode, 0, res.stderr);
        assert.match(res.stdout, /domain:DENIED/);
        assert.match(res.stdout, /suffix:DENIED/);
        assert.match(res.stdout, /redirect:DENIED/);
        assert.equal(deniedFixture.connections, deniedBefore, 'Denied fixture must receive zero TCP connections');

        // 2. host-header-denied: MITM rejects a spoofed Host header differing from TLS target with 403
        const reqsBeforeSpoof = apiFixture.requests.length;
        const spoof = await netMachine.exec(
          [
            'curl',
            '-sS',
            '-o',
            '/dev/null',
            '-w',
            '%{http_code}',
            '-H',
            'Host: evil.local.test',
            `https://api.local.test:${apiFixture.port}/spoof`,
          ],
          { credentialLeases: [lease] },
        );
        assert.equal(spoof.exitCode, 0, spoof.stderr);
        assert.equal(spoof.stdout.trim(), '403');
        assert.equal(
          apiFixture.requests.length,
          reqsBeforeSpoof,
          'Upstream must receive zero requests when Host header is spoofed',
        );
        assert.ok(apiFixture.requests.length > apiReqsBefore);
      } finally {
        lease.revoke();
      }
    });

    // --- Command Errors, Streaming & Runtime Packs ---

    await t.test('command-errors: nonzero result default, check:true CommandError, and MachineError on invalid options', async () => {
      const r1 = await netMachine.exec(['bash', '-lc', 'echo fail-out; echo fail-err >&2; exit 7']);
      assert.equal(r1.exitCode, 7);
      assert.match(r1.stdout, /fail-out/);
      assert.match(r1.stderr, /fail-err/);

      await assert.rejects(
        () => netMachine.exec(['bash', '-lc', 'exit 9'], { check: true }),
        err => err instanceof CommandError && err.code === 'NON_ZERO_EXIT' && err.result?.exitCode === 9,
      );

      await assert.rejects(
        () => netMachine.exec([]),
        err => err instanceof MachineError && err.code === 'INVALID_OPTIONS',
      );
    });

    await t.test('streaming: stdin pipe -> streaming stdout chunks -> wait()', async () => {
      const child = await netMachine.spawn(
        [
          'node',
          '-e',
          'const rl = require("node:readline").createInterface({ input: process.stdin }); rl.on("line", l => process.stdout.write("ECHO:" + l.toUpperCase() + "\\n"));',
        ],
        { stdin: 'pipe' },
      );
      const chunks = [];
      child.stdout.on('data', chunk => chunks.push(chunk.toString('utf8')));
      child.stdin.write('alpha\n');
      child.stdin.end('beta\n');
      const result = await child.wait();
      assert.equal(result.exitCode, 0, result.stderr);
      assert.equal(chunks.join(''), result.stdout);
      assert.match(result.stdout, /ECHO:ALPHA/);
      assert.match(result.stdout, /ECHO:BETA/);
    });
  } finally {
    if (prevHostEnv === undefined) delete process.env.WASMDBOX_HOST_ONLY_SECRET;
    else process.env.WASMDBOX_HOST_ONLY_SECRET = prevHostEnv;
    await Promise.allSettled([
      netMachine?.close(),
      offlineMachine?.close(),
      apiFixture.close(),
      deniedFixture.close(),
      ipv4Trap.close(),
      ipv6Trap?.close(),
    ]);
    rmSync(tempRoot, { recursive: true, force: true });
  }
});
