import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import https from 'node:https';
import { mkdtempSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import selfsigned from 'selfsigned';
import { LinuxMachine, MachineError } from '../dist/index.js';

const ROOT_DIR = fileURLToPath(new URL('../', import.meta.url));
const DISTRO_PATH = join(ROOT_DIR, 'assets/distro/base-debian.erofs');
const image = { distroPath: DISTRO_PATH };
const SPLIT_PACKS = [
  { name: 'node24', path: join(ROOT_DIR, 'assets/distro/pack-node24.erofs') },
  { name: 'python313-uv', path: join(ROOT_DIR, 'assets/distro/pack-python313-uv.erofs') },
  { name: 'git', path: join(ROOT_DIR, 'assets/distro/pack-git.erofs') },
].filter(p => fs.existsSync(p.path));

async function startTestHttpsServer() {
  const cert = await selfsigned.generate(
    [{ name: 'commonName', value: 'api.local.test' }],
    {
      keySize: 2048,
      algorithm: 'sha256',
      extensions: [
        { name: 'subjectAltName', altNames: [{ type: 2, value: 'api.local.test' }, { type: 7, ip: '127.0.0.1' }] },
      ],
    },
  );
  const received = [];
  const server = https.createServer({ key: cert.private, cert: cert.cert }, (req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      received.push({
        method: req.method,
        url: req.url,
        headers: { ...req.headers },
        body,
      });
      res.writeHead(200, { 'content-type': 'application/json', connection: 'keep-alive' });
      res.end(JSON.stringify({
        ok: true,
        auth: req.headers.authorization ?? null,
        custom: req.headers['x-api-key'] ?? null,
        body,
      }));
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  return {
    port: addr.port,
    caPem: cert.cert,
    received,
    close: () => new Promise(resolve => server.close(resolve)),
  };
}

test('LinuxMachine Phase 1 end-to-end verification suite', { timeout: 240_000 }, async (t) => {
  assert.ok(fs.existsSync(DISTRO_PATH), `Missing distro EROFS at ${DISTRO_PATH}`);

  const tempRoot = mkdtempSync(join(tmpdir(), 'wasmdbox-e2e-'));
  const dataDiskPath = join(tempRoot, 'kwdata.img');
  const wsA = join(tempRoot, 'chat-a');
  const wsB = join(tempRoot, 'chat-b');
  const extraRo = join(tempRoot, 'ro-docs');
  mkdirSync(join(wsA, '.protected'), { recursive: true });
  mkdirSync(wsB, { recursive: true });
  mkdirSync(extraRo, { recursive: true });
  writeFileSync(join(wsA, 'hello.txt'), 'version-1');
  writeFileSync(join(wsA, '.protected/protected.txt'), 'immutable');
  writeFileSync(join(wsB, 'secret-b.txt'), 'only-chat-b');
  writeFileSync(join(extraRo, 'readme.md'), 'read-only-doc');

  const httpsTarget = await startTestHttpsServer();

  const bash = (script, opts = {}) => machine.exec(['bash', '-lc', script], opts);

  let machine;
  try {
    // 1. Cold boot + benchmark + disk lock exclusivity
    const bootStart = performance.now();
    machine = await LinuxMachine.boot({
      image,
      dataDisk: { path: dataDiskPath },
      packs: SPLIT_PACKS,
      network: {
        allow: ['api.local.test'],
        dns: { 'api.local.test': ['127.0.0.1'] },
        caCerts: [httpsTarget.caPem],
      },
    });
    const bootMs = Math.round(performance.now() - bootStart);
    const stats = machine.stats();
    console.log(`[BENCH] cold boot: ${bootMs} ms, cpus=${stats.cpus}, memoryMiB=${stats.memoryMiB}, rssMiB=${Math.round(stats.hostRssBytes / 1024 / 1024)}`);

    await t.test('v2.2.0 requires an image and keeps cwd independent of host mounts', async () => {
      await assert.rejects(LinuxMachine.boot(), { code: 'INVALID_OPTIONS' });
      const result = await machine.exec(['pwd'], {
        roots: { '/workspace': { type: 'host', hostPath: wsA } },
      });
      assert.equal(result.stdout.trim(), '/home/user');
    });

    await t.test('exec retains partial output and detects missing commands even with a zero byte cap', async () => {
      for (const outputBytes of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
        await assert.rejects(bash('true', { outputBytes }), { code: 'INVALID_OPTIONS' });
      }
      await assert.rejects(machine.exec(['missing-command-v220'], { outputBytes: 0 }), {
        code: 'COMMAND_NOT_FOUND',
        result: { exitCode: 127, stdout: '', stderr: '', stdoutTruncated: false, stderrTruncated: true },
      });
      await assert.rejects(bash('printf ready; printf warning >&2; sleep 10', { timeoutMs: 1000, outputBytes: 5 }), {
        code: 'TIMEOUT',
        result: { exitCode: -1, stdout: 'ready', stderr: 'warni', stdoutTruncated: false, stderrTruncated: true },
      });
    });

    await t.test('exclusive disk lock rejects second concurrent LinuxMachine on same kwdata.img', async () => {
      await assert.rejects(
        () => LinuxMachine.boot({
          image,
          dataDisk: { path: dataDiskPath },
        }),
        (err) => err instanceof MachineError && err.code === 'DISK_LOCKED',
      );
    });

    await t.test('real Debian 13 toolchain: node 24, python3, uv, git, jq, rg, zram & HOME=/home/user', async () => {
      const t0 = performance.now();
      const res = await bash(
        'node -v && python3 --version && uv --version && git --version && jq --version && rg --version && echo "HOME=$HOME" && id && ls -d /dev/zram0',
        { roots: { '/workspace': { type: 'host', hostPath: wsA } } },
      );
      const execMs = Math.round(performance.now() - t0);
      assert.equal(res.exitCode, 0, res.stderr);
      assert.match(res.stdout, /v24\./);
      assert.match(res.stdout, /Python 3\.13/);
      assert.match(res.stdout, /HOME=\/home\/user/);
      assert.match(res.stdout, /uid=1000/);
      assert.match(res.stdout, /\/dev\/zram0/);
      console.log(`[BENCH] toolchain check exec: ${execMs} ms`);

      const e0 = performance.now();
      const fast = await bash('echo ping', { roots: { '/workspace': { type: 'host', hostPath: wsA } } });
      assert.equal(fast.exitCode, 0);
      assert.equal(fast.stdout.trim(), 'ping');
      console.log(`[BENCH] trivial echo exec: ${Math.round(performance.now() - e0)} ms`);

      // Verify python313-uv ships precompiled unchecked-hash .pyc (immune to mkfs.erofs -T 0)
      const pycCheck = await bash(
        `python3 -B -c 'import importlib.util, os, pip, struct; flags = [struct.unpack("<I", open(importlib.util.cache_from_source(m.__file__), "rb").read(8)[4:8])[0] for m in (os, pip)]; assert flags == [1, 1], f"expected unchecked-hash flags [1, 1], got {flags}"; print("PYC_OK", flags)'`,
        { roots: { '/workspace': { type: 'host', hostPath: wsA } } },
      );
      assert.equal(pycCheck.exitCode, 0, pycCheck.stderr);
      assert.match(pycCheck.stdout, /PYC_OK \[1, 1\]/);
    });

    await t.test('FS-01/02/03: host atomic rename + bumpRootGeneration immediate visibility & denyWritePaths', async () => {
      const r1 = await bash('cat /workspace/hello.txt', {
        roots: { '/workspace': { type: 'host', hostPath: wsA, writable: true, denyWritePaths: ['.protected'] } },
      });
      assert.equal(r1.stdout, 'version-1');

      // Atomic host rename (simulating host edit_file within <1s metatimeout window)
      const tmpFile = join(wsA, 'hello.txt.tmp');
      writeFileSync(tmpFile, 'version-2-atomic');
      renameSync(tmpFile, join(wsA, 'hello.txt'));
      machine.bumpRootGeneration(wsA);

      const r2 = await bash('cat /workspace/hello.txt', {
        roots: { '/workspace': { type: 'host', hostPath: wsA, writable: true, denyWritePaths: ['.protected'] } },
      });
      assert.equal(r2.stdout, 'version-2-atomic', 'Fresh 9p superblock must immediately reflect host atomic rename');

      // denyWritePaths blocks writes/renames/truncates under .protected
      const r3 = await bash(
        'echo hacked > /workspace/.protected/protected.txt 2>&1; echo "RC=$?"',
        { roots: { '/workspace': { type: 'host', hostPath: wsA, writable: true, denyWritePaths: ['.protected'] } } },
      );
      assert.match(r3.stdout, /RC=[1-9]/);
      assert.equal(readFileSync(join(wsA, '.protected/protected.txt'), 'utf8'), 'immutable');

      // Guest write to /workspace persists to host
      const r4 = await bash('printf "from-guest" > /workspace/guest-out.txt', {
        roots: { '/workspace': { type: 'host', hostPath: wsA, writable: true, denyWritePaths: ['.protected'] } },
      });
      assert.equal(r4.exitCode, 0, r4.stderr);
      assert.equal(readFileSync(join(wsA, 'guest-out.txt'), 'utf8'), 'from-guest');
    });

    await t.test('NS-01/02: per-run mount namespace isolation, RO mounts, and hidden /mnt/wasmdbox', async () => {
      const res = await bash([
        'cat /docs/readme.md',
        'echo ""',
        'touch /docs/fail.txt 2>/dev/null && echo "RO_BROKEN" || echo "RO_OK"',
        'ls /mnt/wasmdbox 2>/dev/null && echo "MNT_LEAK" || echo "MNT_HIDDEN"',
        'ls /tmp-files 2>/dev/null && echo "OPT_LEAK" || echo "OPT_ABSENT"',
      ].join('\n'), {
        roots: {
          '/workspace': { type: 'host', hostPath: wsA },
          '/docs': { type: 'host', hostPath: extraRo },
        },
      });
      assert.equal(res.exitCode, 0, res.stderr);
      assert.match(res.stdout, /read-only-doc/);
      assert.match(res.stdout, /RO_OK/);
      assert.match(res.stdout, /MNT_HIDDEN/);
      assert.match(res.stdout, /OPT_ABSENT/);

      // Concurrent commands from Chat A and Chat B see strictly their own /workspace
      const [resA, resB] = await Promise.all([
        bash('sleep 0.2 && ls /workspace', { roots: { '/workspace': { type: 'host', hostPath: wsA } } }),
        bash('sleep 0.2 && ls /workspace', { roots: { '/workspace': { type: 'host', hostPath: wsB } } }),
      ]);
      assert.match(resA.stdout, /hello\.txt/);
      assert.doesNotMatch(resA.stdout, /secret-b\.txt/);
      assert.match(resB.stdout, /secret-b\.txt/);
      assert.doesNotMatch(resB.stdout, /hello\.txt/);
    });

    await t.test('PROC-01: double-fork daemon and stdout-holding background child killed by cgroup.kill before exec resolves', async () => {
      const marker = '/home/user/orphan-heartbeat.txt';
      const res = await bash(
        `rm -f ${marker} && ( ( while true; do date +%s%N >> ${marker}; sleep 0.05; done ) </dev/null >/dev/null 2>&1 & ) && sleep 0.1 && echo parent-done`,
        { roots: { '/workspace': { type: 'host', hostPath: wsA } } },
      );
      assert.equal(res.exitCode, 0, res.stderr);
      assert.match(res.stdout, /parent-done/);

      // Snapshot marker right after exec resolves, wait 300ms, verify no orphan kept writing
      const snap1 = await bash(`wc -l < ${marker} 2>/dev/null || echo 0`);
      await new Promise(r => setTimeout(r, 300));
      const snap2 = await bash(`wc -l < ${marker} 2>/dev/null || echo 0`);
      assert.equal(snap1.stdout.trim(), snap2.stdout.trim(), 'Double-forked daemon must be dead before exec resolves');

      // Background child inheriting stdout MUST NOT hang exec()
      const t0 = performance.now();
      const bgStdout = await bash('sleep 300 & echo immediate-exit', { timeoutMs: 10_000 });
      assert.equal(bgStdout.exitCode, 0, bgStdout.stderr);
      assert.match(bgStdout.stdout, /immediate-exit/);
      assert.ok(performance.now() - t0 < 5_000, 'exec must not wait for background child holding stdout');
    });

    await t.test('Round A P0/P1 hardening: PID namespace /proc isolation, seccomp AF_VSOCK block, privileged PATH, invalid limits', async () => {
      // 1. Fresh PID namespace: PID 1 is this run's process; concurrent run's /proc/<pid> is invisible
      const procCheck = await bash('echo "SELF=$$" && ls /proc | grep -E "^[0-9]+$" | wc -l');
      assert.equal(procCheck.exitCode, 0, procCheck.stderr);
      assert.match(procCheck.stdout, /SELF=1/);

      // 2. AF_VSOCK port 564 (9p server) is blocked by seccomp-BPF even on networked runs!
      const vsockCheck = await bash(`python3 -c "
import socket, errno
try:
    s = socket.socket(socket.AF_VSOCK, socket.SOCK_STREAM)
    s.connect((2, 564))
    print('VSOCK_LEAK')
except OSError as e:
    print('VSOCK_SECCOMP_BLOCKED:' + str(e.errno))
"`);
      assert.equal(vsockCheck.exitCode, 0, vsockCheck.stderr);
      assert.match(vsockCheck.stdout, /VSOCK_SECCOMP_BLOCKED:13/); // EACCES

      // 3. Privileged run gets system-only PATH (no /home/user/.local/bin)
      const privPath = await bash('echo "$PATH"', { privileged: true });
      assert.equal(privPath.exitCode, 0);
      assert.ok(!privPath.stdout.includes('/home/user'), 'privileged PATH must not include /home/user');

      // 4. Invalid cgroup limits rejected upfront
      await assert.rejects(() => bash('true', { memoryMaxBytes: -1 }), { code: 'INVALID_OPTIONS' });
      await assert.rejects(() => bash('true', { pidsMax: 0 }), { code: 'INVALID_OPTIONS' });
    });

    await t.test('RPC-01/02: 200 KiB & 512 KiB scripts bypass 64 KiB TTY limit; >1 MiB stdout truncates without killing', async () => {
      const padding200k = '# ' + 'x'.repeat(200 * 1024) + '\n';
      const r200 = await bash(`${padding200k}echo "OK_200K"`, {
        roots: { '/workspace': { type: 'host', hostPath: wsA } },
      });
      assert.equal(r200.exitCode, 0, r200.stderr);
      assert.equal(r200.stdout.trim(), 'OK_200K');

      const padding512k = '# ' + 'y'.repeat(512 * 1024) + '\n';
      const r512 = await bash(`${padding512k}echo "OK_512K"`, {
        roots: { '/workspace': { type: 'host', hostPath: wsA } },
      });
      assert.equal(r512.exitCode, 0, r512.stderr);
      assert.equal(r512.stdout.trim(), 'OK_512K');

      // Generate 1.5 MiB stdout, write sentinel file at the end -> script must NOT be SIGKILLed, exit 0, stdout truncated
      const rBig = await bash(
        `node -e "process.stdout.write('A'.repeat(1_500_000));" && printf "SURVIVED" > /workspace/survived.txt`,
        {
          roots: { '/workspace': { type: 'host', hostPath: wsA, writable: true } },
          outputBytes: 64 * 1024,
        },
      );
      assert.equal(rBig.exitCode, 0, rBig.stderr);
      assert.equal(rBig.stdoutTruncated, true);
      assert.ok(Buffer.byteLength(rBig.stdout) <= 64 * 1024);
      assert.equal(readFileSync(join(wsA, 'survived.txt'), 'utf8'), 'SURVIVED');
    });

    await t.test('AUTH-01/02: MITM CA trust (curl/node/python), dual accounts, live revoke, DNS exfil block', async () => {
      const url = `https://api.local.test:${httpsTarget.port}/echo`;
      const lease1 = machine.grantCredentials({
        ACCT1: { hosts: ['api.local.test'], ports: [httpsTarget.port], value: 'REAL_SECRET_ONE' },
      });
      const lease2 = machine.grantCredentials({
        ACCT2: { hosts: ['api.local.test'], ports: [httpsTarget.port], value: 'REAL_SECRET_TWO' },
      });
      const tok1 = lease1.env.ACCT1;
      const tok2 = lease2.env.ACCT2;
      assert.equal(tok1.length, 128);
      assert.equal(tok2.length, 128);

      // curl trusts injected CA & substitutes both account tokens on the same host
      const curlRes = await bash(
        `curl -sS -H "Authorization: Bearer $ACCT1" -H "X-Api-Key: $ACCT2" "${url}"`,
        { env: { ACCT1: tok1, ACCT2: tok2 } },
      );
      assert.equal(curlRes.exitCode, 0, curlRes.stderr);
      const curlJson = JSON.parse(curlRes.stdout);
      assert.equal(curlJson.auth, 'Bearer REAL_SECRET_ONE');
      assert.equal(curlJson.custom, 'REAL_SECRET_TWO');

      // Node & Python also trust the injected CA automatically
      const langRes = await bash(
        `node -e "fetch('${url}', { headers: { Authorization: 'Bearer ' + process.env.ACCT1 } }).then(r=>r.json()).then(d=>console.log('NODE:' + d.auth))" && ` +
        `python3 -c "import os, urllib.request, json; req=urllib.request.Request('${url}', headers={'Authorization':'Bearer ' + os.environ['ACCT2']}); print('PY:' + json.loads(urllib.request.urlopen(req).read())['auth'])"`,
        { env: { ACCT1: tok1, ACCT2: tok2 } },
      );
      assert.equal(langRes.exitCode, 0, langRes.stderr);
      assert.match(langRes.stdout, /NODE:Bearer REAL_SECRET_ONE/);
      assert.match(langRes.stdout, /PY:Bearer REAL_SECRET_TWO/);

      // Revoking lease1 stops substituting ACCT1 immediately while lease2 keeps working
      lease1.revoke();
      const afterRevoke = await bash(
        `curl -sS -H "Authorization: Bearer $ACCT1" -H "X-Api-Key: $ACCT2" "${url}"`,
        { env: { ACCT1: tok1, ACCT2: tok2 } },
      );
      assert.equal(afterRevoke.exitCode, 0, afterRevoke.stderr);
      const afterJson = JSON.parse(afterRevoke.stdout);
      assert.equal(afterJson.auth, `Bearer ${tok1}`, 'Revoked token must NOT be substituted');
      assert.equal(afterJson.custom, 'REAL_SECRET_TWO', 'Unrevoked peer account must still work');
      lease2.revoke();

      // Pure L4 tunnel (0 active secret leases) trusts configured caCerts in Node & strips reserved TLS / NODE_OPTIONS vars from both env and forged credentialLeases
      const tunnelAndStrip = await bash(
        `node -e "if (process.env.NODE_OPTIONS || process.env.SSL_CERT_DIR || process.env.GIT_SSL_CAPATH) throw new Error('LEAKED_TLS_ENV'); fetch('${url}').then(r=>r.json()).then(d=>console.log('L4_NODE_OK:' + d.ok + ':' + process.env.SSL_CERT_FILE))"`,
        {
          env: {
            NODE_OPTIONS: '--require=/nonexistent-injected-hook.cjs',
            SSL_CERT_DIR: '/tmp/attacker-certs',
            GIT_SSL_CAPATH: '/tmp/attacker-git-certs',
            SSL_CERT_FILE: '/tmp/attacker-ca.pem',
            NODE_EXTRA_CA_CERTS: '/tmp/attacker-ca.pem',
          },
          credentialLeases: [
            {
              leaseId: 'structural-forged-lease',
              revoked: false,
              env: {
                NODE_OPTIONS: '--require=/forged-lease-hook.cjs',
                SSL_CERT_FILE: '/tmp/forged-lease.pem',
              },
              revoke() {},
            },
          ],
        },
      );
      assert.equal(tunnelAndStrip.exitCode, 0, tunnelAndStrip.stderr);
      assert.match(tunnelAndStrip.stdout, /L4_NODE_OK:true:\/run\/wasmdbox\/ca\/ca-bundle\.crt/);

      // Disallowed external domain fails closed without DNS exfiltration
      const blocked = await bash('curl -sS --max-time 5 https://exfil.evil-example.invalid/ 2>&1; echo "RC=$?"');
      assert.match(blocked.stdout, /RC=[1-9]/);
    });

    await t.test('JS-01: isolateNetwork + isolateHome block IP/AF_VSOCK/home, spawn() streams 10 MiB cleanly', async () => {
      await bash('printf "private-user-home-secret" > /home/user/.roundb-secret', { roots: {} });
      const homeIsolated = await bash(
        'test ! -e /home/user/.roundb-secret && echo HOME_ISOLATED_OK',
        { isolateNetwork: true, isolateHome: true, roots: {} },
      );
      assert.equal(homeIsolated.exitCode, 0, homeIsolated.stderr);
      assert.match(homeIsolated.stdout, /HOME_ISOLATED_OK/);
      const homeStillThere = await bash('cat /home/user/.roundb-secret && rm -f /home/user/.roundb-secret', { roots: {} });
      assert.equal(homeStillThere.stdout, 'private-user-home-secret');

      const netCheck = await bash(
        `python3 -c "
import socket, sys
try:
    s = socket.create_connection(('127.0.0.1', ${httpsTarget.port}), timeout=2)
    print('TCP_LEAK')
    sys.exit(1)
except OSError as e:
    print('TCP_BLOCKED:' + type(e).__name__)
try:
    vs = socket.socket(socket.AF_VSOCK, socket.SOCK_STREAM)
    vs.settimeout(2)
    vs.connect((2, 80))
    print('VSOCK_LEAK')
    sys.exit(1)
except OSError as e:
    print('VSOCK_BLOCKED:' + str(e.errno))
"`,
        { isolateNetwork: true, roots: {} },
      );
      assert.equal(netCheck.exitCode, 0, netCheck.stderr);
      assert.match(netCheck.stdout, /TCP_BLOCKED/);
      assert.match(netCheck.stdout, /VSOCK_BLOCKED/);

      // Stream 10 MiB binary through spawn() and verify exact SHA-256
      const expectedBytes = 10 * 1024 * 1024;
      const hash = createHash('sha256');
      let total = 0;
      const handle = await machine.spawn(
        ['node', '-e', `
const chunk = Buffer.alloc(65536);
for (let i = 0; i < chunk.length; i++) chunk[i] = (i * 31) & 0xff;
let remaining = ${expectedBytes};
function pump() {
  while (remaining > 0) {
    const n = Math.min(remaining, chunk.length);
    remaining -= n;
    if (!process.stdout.write(chunk.subarray(0, n))) {
      process.stdout.once('drain', pump);
      return;
    }
  }
}
pump();
`],
        { isolateNetwork: true, roots: {} },
      );
      handle.stdout.on('data', (chunk) => {
        total += chunk.length;
        hash.update(chunk);
      });
      const done = await handle.wait();
      assert.deepEqual(done, { exitCode: 0 });
      assert.equal(total, expectedBytes);

      const expectedHash = createHash('sha256');
      const chunk = Buffer.alloc(65536);
      for (let i = 0; i < chunk.length; i++) chunk[i] = (i * 31) & 0xff;
      let rem = expectedBytes;
      while (rem > 0) {
        const n = Math.min(rem, chunk.length);
        expectedHash.update(chunk.subarray(0, n));
        rem -= n;
      }
      assert.equal(hash.digest('hex'), expectedHash.digest('hex'));
    });

    await t.test('Guest HTTP server preview via machine.fetch() and connect()', async () => {
      const srv = await machine.spawn(
        ['node', '-e', `
const http = require('node:http');
const s = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/plain' });
  res.end('hello-from-guest:' + req.url);
});
s.listen(18080, '127.0.0.1', () => console.log('READY'));
`],
        { roots: {} },
      );
      await new Promise((resolve, reject) => {
        let out = '';
        const timer = setTimeout(() => reject(new Error('Guest HTTP server did not start')), 15_000);
        srv.stdout.on('data', c => {
          out += c.toString('utf8');
          if (out.includes('READY')) {
            clearTimeout(timer);
            resolve();
          }
        });
      });

      const resp = await machine.fetch('http://127.0.0.1:18080/preview-check');
      assert.equal(resp.status, 200);
      assert.equal(await resp.text(), 'hello-from-guest:/preview-check');

      await srv.kill();
      await assert.rejects(() => srv.wait(), (err) => err?.code === 'KILLED');
    });

    await t.test('Tool packs: hot mountPack(), unmountPack(), SHA-256 rejection, and /run/wasmdbox/pack-src hidden', async () => {
      const gitPack = join(ROOT_DIR, 'assets/distro/pack-git.erofs');
      assert.ok(machine.mountedPacks().includes('git'));
      await machine.unmountPack('git');
      assert.ok(!machine.mountedPacks().includes('git'));
      const missing = await bash('command -v git || echo GIT_UNMOUNTED');
      assert.match(missing.stdout, /GIT_UNMOUNTED/);

      // SHA-256 mismatch must fail closed
      await assert.rejects(
        () => machine.mountPack({ name: 'git', path: gitPack, sha256: '0'.repeat(64) }),
        err => err instanceof MachineError && err.code === 'IMAGE_INVALID',
      );

      // Hot-mount pack back at runtime without rebooting VM
      await machine.mountPack({ name: 'git', path: gitPack });
      assert.ok(machine.mountedPacks().includes('git'));
      const restored = await bash('git --version && ls /run/wasmdbox/pack-src 2>/dev/null || echo PACK_SRC_HIDDEN');
      assert.equal(restored.exitCode, 0, restored.stderr);
      assert.match(restored.stdout, /git version/);
      assert.match(restored.stdout, /PACK_SRC_HIDDEN/);

      // Logical overlayfs merge: mount two separate .erofs packs into a single read-only /opt/wasmdbox tree
      const nodePack = join(ROOT_DIR, 'assets/distro/pack-node24.erofs');
      await machine.mountPack({ name: 'ovl-node', path: nodePack, overlayTarget: '/opt/wasmdbox' });
      await machine.mountPack({ name: 'ovl-git', path: gitPack, overlayTarget: '/opt/wasmdbox' });
      const ovlCheck = await bash(
        '/opt/wasmdbox/bin/node -v && /opt/wasmdbox/bin/git --version && (touch /opt/wasmdbox/ro-test 2>/dev/null && echo OVL_RW || echo OVL_RO_OK) && (ls /run/wasmdbox/pack-mnt 2>/dev/null && echo MNT_LEAK || echo MNT_HIDDEN)',
      );
      assert.equal(ovlCheck.exitCode, 0, ovlCheck.stderr);
      assert.match(ovlCheck.stdout, /v24\./);
      assert.match(ovlCheck.stdout, /git version/);
      assert.match(ovlCheck.stdout, /OVL_RO_OK/);
      assert.match(ovlCheck.stdout, /MNT_HIDDEN/);

      // Unmounting one member seamlessly transitions /opt/wasmdbox from 2-layer overlayfs to 1-layer RO bind
      await machine.unmountPack('ovl-git');
      const ovlSingle = await bash('/opt/wasmdbox/bin/node -v && (test -e /opt/wasmdbox/bin/git && echo GIT_LEFT || echo GIT_REMOVED)');
      assert.equal(ovlSingle.exitCode, 0, ovlSingle.stderr);
      assert.match(ovlSingle.stdout, /v24\./);
      assert.match(ovlSingle.stdout, /GIT_REMOVED/);

      await machine.unmountPack('ovl-node');
      const ovlEmpty = await bash('test -e /opt/wasmdbox/bin/node && echo NODE_LEFT || echo OVL_EMPTY');
      assert.match(ovlEmpty.stdout, /OVL_EMPTY/);
    });

    await t.test('MemoryRootMount: concurrent isolation, binary random seek, EROFS, and zero new 9p slots', async () => {
      await assert.rejects(() => bash('true', {
        roots: { '/doc-in': { type: 'memory', files: { 'sub/note.txt': 'bad' } } },
      }), { code: 'INVALID_OPTIONS' });
      const mountedBefore = machine.stats().mountedRoots;

      // Build a 4 MiB binary with distinct head/mid/tail markers
      const bigBin = Buffer.alloc(4 * 1024 * 1024, 0x2a);
      bigBin.write('HEAD', 0, 'ascii');
      bigBin.write('MID!', 2 * 1024 * 1024, 'ascii');
      bigBin.write('TAIL', bigBin.length - 4, 'ascii');

      const [rA, rB] = await Promise.all([
        machine.exec(
          [
            'node',
            '-e',
            `
const fs = require('node:fs');
const fd = fs.openSync('/doc-in/input.bin', 'r');
const b1 = Buffer.alloc(4), b2 = Buffer.alloc(4), b3 = Buffer.alloc(4);
fs.readSync(fd, b1, 0, 4, 0);
fs.readSync(fd, b2, 0, 4, 2 * 1024 * 1024);
fs.readSync(fd, b3, 0, 4, 4 * 1024 * 1024 - 4);
fs.closeSync(fd);
let roErr = 'NONE';
try { fs.writeFileSync('/doc-in/hack', 'x'); } catch (e) { roErr = e.code; }
const emptyList = fs.readdirSync('/empty-mem');
const casePair = fs.readFileSync('/doc-in/A', 'utf8') + ':' + fs.readFileSync('/doc-in/a', 'utf8');
const hasJobs = fs.existsSync('/run/wasmdbox/jobs');
console.log(JSON.stringify({
  markers: b1.toString() + ',' + b2.toString() + ',' + b3.toString(),
  roErr,
  emptyCount: emptyList.length,
  casePair,
  hasJobs,
  note: fs.readFileSync('/doc-in/note.txt', 'utf8'),
}));
`,
          ],
          {
            cwd: '/tmp',
            roots: {
              '/doc-in': {
                type: 'memory', files: {
                  'input.bin': bigBin,
                  'note.txt': 'from-run-A',
                  A: 'UPPER',
                  a: 'lower',
                },
              },
              '/empty-mem': { type: 'memory', files: {} },
              '/workspace': { type: 'host', hostPath: wsA, writable: true },
            },
            isolateNetwork: true,
            isolateHome: true,
            timeoutMs: 30_000,
          },
        ),
        machine.exec(
          ['sh', '-c', 'test ! -e /doc-in/input.bin && cat /doc-in/note.txt'],
          {
            cwd: '/tmp',
            roots: { '/doc-in': { type: 'memory', files: { 'note.txt': 'from-run-B' } } },
            isolateNetwork: true,
            isolateHome: true,
            timeoutMs: 30_000,
          },
        ),
      ]);

      assert.equal(rA.exitCode, 0, rA.stderr);
      const parsedA = JSON.parse(rA.stdout.trim());
      assert.equal(parsedA.markers, 'HEAD,MID!,TAIL');
      assert.equal(parsedA.roErr, 'EROFS');
      assert.equal(parsedA.emptyCount, 0);
      assert.equal(parsedA.casePair, 'UPPER:lower');
      assert.equal(parsedA.hasJobs, false);
      assert.equal(parsedA.note, 'from-run-A');

      assert.equal(rB.exitCode, 0, rB.stderr);
      assert.equal(rB.stdout, 'from-run-B');
      assert.equal(machine.stats().mountedRoots, mountedBefore);

      // Verify exec() preserves hostEntriesOmitted on CommandError.result even when timing out
      const symDir = join(tempRoot, 'sym-timeout');
      mkdirSync(symDir, { recursive: true });
      fs.symlinkSync('/etc/passwd', join(symDir, 'escaped-link'));
      await assert.rejects(
        () =>
          machine.exec(['sh', '-c', 'ls /sym >/dev/null && sleep 5'], {
            roots: { '/sym': { type: 'host', hostPath: symDir } },
            timeoutMs: 250,
          }),
        err => {
          assert.equal(err.code, 'TIMEOUT');
          assert.ok((err.result?.hostEntriesOmitted ?? 0) >= 1, 'TIMEOUT result must retain hostEntriesOmitted');
          return true;
        },
      );
    });

    await t.test('Persistence across reboot & resetSystemOverlay() preserving /home/user', async () => {
      const w1 = await bash('printf "keep-me-forever" > "$HOME/my-note.txt"');
      assert.equal(w1.exitCode, 0, w1.stderr);
      const wSys = await bash('mkdir -p /usr/local/share/sys-layer && printf "sys-state" > /usr/local/share/sys-layer/flag', { privileged: true });
      assert.equal(wSys.exitCode, 0, wSys.stderr);
      await machine.close();

      // Reboot on the same kwdata.img -> both user file AND system overlay persist
      machine = await LinuxMachine.boot({
        image,
        dataDisk: { path: dataDiskPath },
        packs: SPLIT_PACKS,
      });
      const r1 = await bash('cat "$HOME/my-note.txt" && echo ":" && cat /usr/local/share/sys-layer/flag');
      assert.equal(r1.exitCode, 0, r1.stderr);
      assert.match(r1.stdout, /keep-me-forever/);
      assert.match(r1.stdout, /sys-state/);

      // resetSystemOverlay() marks overlay for discard on next boot while keeping /home/user intact!
      await machine.resetSystemOverlay();
      await machine.close();
      machine = await LinuxMachine.boot({
        image,
        dataDisk: { path: dataDiskPath },
        packs: SPLIT_PACKS,
      });
      const r2 = await bash('cat "$HOME/my-note.txt" && (test -e /usr/local/share/sys-layer/flag && echo "SYS_REMAINED" || echo "SYS_RESET_OK")');
      assert.equal(r2.exitCode, 0, r2.stderr);
      assert.match(r2.stdout, /keep-me-forever/);
      assert.match(r2.stdout, /SYS_RESET_OK/);
    });
  } finally {
    if (machine) await machine.close().catch(() => {});
    await httpsTarget.close().catch(() => {});
    rmSync(tempRoot, { recursive: true, force: true });
  }
});
