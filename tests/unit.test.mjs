import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { createPolicy } from '../dist/internal/policy.js';
import { SecretReplacer, SECRET_TOKEN_BYTES } from '../dist/internal/secret-replacer.js';
import { acquireDiskLock } from '../dist/internal/disk-lock.js';
import { GuardedHostFs } from '../dist/internal/guarded-host-fs.js';
import { ReadOnlyFileFs } from '../dist/internal/readonly-file-fs.js';

test('network policy blocks private IPs by default, blocks disallowed domains before DNS, and filters resolved IPs', () => {
  const defaultPolicy = createPolicy();
  assert.throws(() => defaultPolicy.checkHost('127.0.0.1'));
  assert.throws(() => defaultPolicy.checkHost('169.254.169.254'));
  assert.throws(() => defaultPolicy.checkHost('10.0.0.5'));
  assert.throws(() => defaultPolicy.select('rebind.example.com', [{ address: '127.0.0.1' }]));
  assert.equal(defaultPolicy.select('public.example.com', [{ address: '93.184.216.34' }])[0].address, '93.184.216.34');

  const policy = createPolicy({ allow: ['api.example.com', '*.trusted.dev'] });
  assert.doesNotThrow(() => policy.checkDomainBeforeDns('api.example.com'));
  assert.doesNotThrow(() => policy.checkDomainBeforeDns('sub.trusted.dev'));
  assert.throws(() => policy.checkDomainBeforeDns('evil.attacker.com'));

  const ok = policy.select('api.example.com', [{ address: '93.184.216.34' }]);
  assert.equal(ok.length, 1);
  assert.equal(ok[0].address, '93.184.216.34');
  assert.throws(() => policy.select('api.example.com', [{ address: '127.0.0.1' }]));
  assert.throws(() => policy.select('api.example.com', [{ address: '169.254.169.254' }]));
  assert.throws(() => policy.select('api.example.com', [{ address: '10.0.0.5' }]));

  const cidrPolicy = createPolicy({ allow: ['127.0.0.1/32'] });
  assert.doesNotThrow(() => cidrPolicy.checkDomainBeforeDns('localhost'));
  const loop = cidrPolicy.select('localhost', [{ address: '127.0.0.1' }]);
  assert.equal(loop[0].address, '127.0.0.1');
  assert.throws(() => cidrPolicy.select('localhost', [{ address: '10.0.0.1' }]));
});

test('SecretReplacer handles 128-byte chunk-split placeholders and live revocation', async () => {
  const tokenStr = 'T'.repeat(SECRET_TOKEN_BYTES);
  let active = [
    { leaseId: 'L1', token: Buffer.from(tokenStr, 'utf8'), value: Buffer.from('real-alpha-123', 'utf8') },
  ];
  const matched = [];
  const xform = new SecretReplacer(() => active, id => matched.push(id));

  const chunks = [];
  xform.on('data', chunk => chunks.push(chunk));

  // Split 128-byte token across two writes
  xform.write(Buffer.from('Authorization: Bearer ' + tokenStr.slice(0, 50)));
  xform.write(Buffer.from(tokenStr.slice(50) + '\r\n'));

  // Revoke lease mid-stream; subsequent writes must NOT substitute
  active = [];
  xform.write(Buffer.from('Next: ' + tokenStr + '\r\n'));
  xform.end();

  await new Promise(resolve => xform.once('end', resolve));
  const out = Buffer.concat(chunks).toString('utf8');
  assert.equal(out, `Authorization: Bearer real-alpha-123\r\nNext: ${tokenStr}\r\n`);
  assert.deepEqual(matched, ['L1']);
});

test('acquireDiskLock rejects concurrent opener and recovers stale PID locks', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wasmdbox-lock-'));
  try {
    const disk = join(dir, 'kwdata.img');
    const lock1 = acquireDiskLock(disk);
    assert.throws(() => acquireDiskLock(disk), /already locked/);
    lock1.release();

    // Simulate a crashed process lock file with dead PID
    writeFileSync(`${disk}.lock`, JSON.stringify({ pid: 999999, startedAt: Date.now() }));
    const lock2 = acquireDiskLock(disk);
    lock2.release();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('GuardedHostFs enforces denyWritePaths, readOnly, and symlink escape protection', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wasmdbox-gfs-'));
  const outside = mkdtempSync(join(tmpdir(), 'wasmdbox-outside-'));
  try {
    mkdirSync(join(dir, '.protected'), { recursive: true });
    writeFileSync(join(dir, '.protected/config.json'), '{"locked":true}');
    writeFileSync(join(dir, 'hello.txt'), 'world');
    writeFileSync(join(outside, 'secret.txt'), 'host-secret');
    symlinkSync(join(outside, 'secret.txt'), join(dir, 'escape-link'));

    const gfs = new GuardedHostFs({
      hostPath: dir,
      readOnly: false,
      denyWritePaths: ['.protected'],
    });

    // Listing omits escape symlink and increments entriesOmitted
    const entries = gfs.readdir('/').map(e => e.name);
    assert.ok(entries.includes('hello.txt'));
    assert.ok(entries.includes('.protected'));
    assert.ok(!entries.includes('escape-link'));
    assert.ok(gfs.entriesOmitted >= 1);

    // Reading .protected is allowed, mutating it is denied with EPERM
    const rd = gfs.open('/.protected/config.json', { read: true });
    const data = rd.read(0, 64);
    assert.equal(Buffer.from(data).toString('utf8'), '{"locked":true}');
    rd.close();

    assert.throws(() => gfs.open('/.protected/config.json', { write: true }), /protected|EPERM/i);
    assert.throws(() => gfs.setattr('/.protected/config.json', { size: 0 }), /protected|EPERM/i);
    assert.throws(() => gfs.remove('/.protected/config.json'), /protected|EPERM/i);
    assert.throws(() => gfs.rename('/hello.txt', '/.protected/hijack.txt'), /protected|EPERM/i);
    assert.throws(() => gfs.rename('/.protected/config.json', '/stolen.json'), /protected|EPERM/i);

    // Normal writes work
    const wr = gfs.create('/created.txt', 0o644);
    wr.write(0, Buffer.from('ok!'));
    wr.close();
    assert.equal(fs.readFileSync(join(dir, 'created.txt'), 'utf8'), 'ok!');

    gfs.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test('ReadOnlyFileFs exposes only the single target file read-only and hides siblings', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wasmdbox-rofile-'));
  try {
    const packFile = join(dir, 'sample.erofs');
    const sibling = join(dir, 'sibling-secret.txt');
    writeFileSync(packFile, 'EROFS-PAYLOAD');
    writeFileSync(sibling, 'DO-NOT-EXPOSE');

    const rofs = new ReadOnlyFileFs(packFile);
    assert.deepEqual(rofs.readdir('/').map(e => e.name), ['pack.erofs']);
    assert.throws(() => rofs.getattr('/sibling-secret.txt'), { code: 'ENOENT' });

    const fh = rofs.open('/pack.erofs', { read: true });
    assert.equal(Buffer.from(fh.read(0, 64)).toString('utf8'), 'EROFS-PAYLOAD');
    fh.close();

    assert.throws(() => rofs.open('/pack.erofs', { write: true }), /EROFS|read-only/i);
    assert.throws(() => rofs.create('/x', 0o644), /EROFS|read-only/i);
    assert.throws(() => rofs.remove('/pack.erofs', false), /EROFS|read-only/i);
    rofs.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CredentialLeaseStore enforces 128-byte placeholders, blocks reserved TLS env vars, and aborts active streams on revoke', async () => {
  const { createCredentialLeaseStore } = await import('../dist/internal/credential-leases.js');
  const store = createCredentialLeaseStore();

  assert.throws(() => store.grantCredentials({ SSL_CERT_FILE: { value: 'x', hosts: ['api.example.com'] } }), /TLS/);
  assert.throws(() => store.grantCredentials({ NODE_OPTIONS: { value: 'x', hosts: ['api.example.com'] } }), /TLS/);

  const lease = store.grantCredentials({ API_KEY: { value: 'real-secret', hosts: ['api.example.com'] } });
  assert.equal(Buffer.byteLength(lease.env.API_KEY, 'utf8'), SECRET_TOKEN_BYTES);
  assert.equal(store.activeReplacementsFor('api.example.com', 443).length, 1);
  assert.equal(store.activeReplacementsFor('other.example.com', 443).length, 0);

  let aborted = 0;
  store.registerStreamAbort(lease.leaseId, () => { aborted++; });
  lease.revoke();
  assert.equal(lease.revoked, true);
  assert.equal(aborted, 1);
  assert.equal(store.activeReplacementsFor('api.example.com', 443).length, 0);
  store.close();
});

test('virtual root and overlayTarget validators reject reserved, overlapping, or unnormalized paths', async () => {
  const { validateGuestVirtualRootSet } = await import('../dist/internal/root-mounts.js');
  const { validateOverlayTarget } = await import('../dist/internal/pack-mounts.js');

  assert.doesNotThrow(() => validateGuestVirtualRootSet(['/workspace', '/app']));
  assert.throws(() => validateGuestVirtualRootSet(['/etc']), /system directory/);
  assert.throws(() => validateGuestVirtualRootSet(['/workspace', '/workspace/sub']), /Overlapping/);

  assert.equal(validateOverlayTarget('/opt/wasmdbox'), '/opt/wasmdbox');
  assert.throws(() => validateOverlayTarget('/opt/packs'), /excluding \/opt\/packs/);
  assert.throws(() => validateOverlayTarget('/opt/bad:colon'), /Invalid overlayTarget/);
});

test('prepareLargeArgvJob stages >8 KiB shell scripts into MemoryFs and preserves short commands inline', async () => {
  const { MemoryFs } = await import('unkernel/node');
  const { prepareLargeArgvJob } = await import('../dist/internal/process-io.js');
  const jobsFs = new MemoryFs();

  const small = prepareLargeArgvJob(jobsFs, 'run1', ['bash', '-lc', 'echo hi']);
  assert.equal(small.jobFileName, undefined);
  assert.deepEqual(small.effectiveArgv, ['bash', '-lc', 'echo hi']);

  const bigScript = 'echo ' + 'a'.repeat(9000);
  const big = prepareLargeArgvJob(jobsFs, 'run2', ['/usr/bin/bash', '-lc', bigScript]);
  assert.equal(big.jobFileName, '/run2.sh');
  assert.deepEqual(big.effectiveArgv, ['/usr/bin/bash', '-l', '/run/wasmdbox/job']);
});

test('Wave-3: policy blocks literal private/denied IPs when allow is omitted, and drainStream drops partial UTF-8 cleanly at truncation cap', async () => {
  const { Readable } = await import('node:stream');
  const { drainStream } = await import('../dist/internal/process-io.js');

  const denyOnly = createPolicy({ deny: ['203.0.113.0/24'] });
  assert.throws(() => denyOnly.checkHost('203.0.113.42'));
  assert.throws(() => denyOnly.checkHost('127.0.0.1'));
  assert.doesNotThrow(() => denyOnly.checkHost('93.184.216.34'));

  const intranet = createPolicy({
    allowPrivate: true,
    deny: ['127.0.0.0/8', '169.254.0.0/16'],
  });
  assert.doesNotThrow(() => intranet.checkHost('100.64.18.60'));
  assert.throws(() => intranet.checkHost('127.0.0.1'));
  assert.throws(() => intranet.checkHost('169.254.169.254'));

  // 4-byte emoji ('🚀') split across maxBytes truncation boundary across every offset (0..3 tail bytes)
  for (const prefixLen of [8, 9, 10, 11]) {
    const raw = Buffer.concat([Buffer.from('A'.repeat(prefixLen), 'utf8'), Buffer.from('🚀结尾', 'utf8')]);
    const source = new ReadableStream({
      start(ctrl) {
        ctrl.enqueue(raw.subarray(0, 10));
        ctrl.enqueue(raw.subarray(10));
        ctrl.close();
      },
    });
    const out = new Readable({ read() {} });
    const res = await drainStream(source, out, 11, false);
    assert.equal(res.truncated, true);
    assert.equal(res.text.includes('\uFFFD'), false);
    assert.equal(res.text, 'A'.repeat(prefixLen));
  }
});

test('Wave-3: validateGuestVirtualRootSet catches non-adjacent ancestor overlaps and >32 bind cap', async () => {
  const { validateGuestVirtualRootSet, MAX_VIRTUAL_ROOT_BINDS } = await import('../dist/internal/root-mounts.js');

  assert.throws(() => validateGuestVirtualRootSet(['/x', '/x-y', '/x/z']), /Overlapping/);
  const tooMany = Array.from({ length: MAX_VIRTUAL_ROOT_BINDS + 1 }, (_, i) => `/r${i}`);
  assert.throws(() => validateGuestVirtualRootSet(tooMany), /Too many virtual root mounts/);
});

test('Wave-3: createMitmCa enforces 128-entry LRU cap under waved concurrency and rejects >128 simultaneous cold keygens', async () => {
  const { createMitmCa } = await import('../dist/internal/mitm-ca.js');
  const ca = await createMitmCa();
  try {
    const hosts = Array.from({ length: 180 }, (_, i) => `h-${i}.wave3.test`);
    for (let offset = 0; offset < hosts.length; offset += 60) {
      const batch = hosts.slice(offset, offset + 60);
      await Promise.all([
        ...batch.map(h => ca.leafFor(h)),
        ...batch.slice(0, 15).map(h => ca.leafFor(h)),
      ]);
    }
    // Recent 128 hosts (52..179) must be exact cached references; oldest (0) must have been evicted
    const recent1 = await Promise.all(hosts.slice(52).map(h => ca.leafFor(h)));
    const recent2 = await Promise.all(hosts.slice(52).map(h => ca.leafFor(h)));
    assert.equal(recent1.filter((c, i) => c === recent2[i]).length, 128);
  } finally {
    ca.close();
  }

  const caBurst = await createMitmCa();
  try {
    const settled = await Promise.allSettled(
      Array.from({ length: 135 }, (_, i) => caBurst.leafFor(`burst-${i}.test`)),
    );
    const fulfilled = settled.filter(s => s.status === 'fulfilled').length;
    const rejected = settled.filter(s => s.status === 'rejected');
    assert.equal(fulfilled, 128);
    assert.equal(rejected.length, 7);
    assert.match(String(rejected[0].reason), /Certificate cache is busy/);
    // Cache recovers cleanly once the 128 keygens finish
    const recovered = await caBurst.leafFor('after-burst.test');
    assert.ok(recovered.cert.includes('BEGIN CERTIFICATE'));
  } finally {
    caBurst.close();
  }
});

test('Wave-3: RootMountManager enforces LRU idle eviction, rmdir cleanup, acquire/bumpGeneration race safety, and recreated inode detection', async () => {
  const { RootMountManager } = await import('../dist/internal/root-mounts.js');
  const baseDir = mkdtempSync(join(tmpdir(), 'wasmdbox-rmm-'));
  try {
    const unmounted = [];
    const rmdirs = [];
    let mountGate = null;
    const fakeVm = {
      async mount(guestMountPath) {
        if (mountGate) await mountGate;
        return {
          async unmount() {
            unmounted.push(guestMountPath);
          },
        };
      },
      async exec(cmd, args) {
        if (cmd === '/bin/rmdir') rmdirs.push(args[0]);
        return { exitCode: 0, stdout: '', stderr: '' };
      },
    };

    const mgr = new RootMountManager(fakeVm, 4);
    const dirs = Array.from({ length: 10 }, (_, i) => {
      const p = join(baseDir, `ws-${i}`);
      mkdirSync(p, { recursive: true });
      return p;
    });

    for (const d of dirs) {
      const entry = await mgr.acquire({ hostPath: d, readOnly: false });
      mgr.release(entry);
    }
    await mgr.drainRetiring();
    assert.equal(mgr.size, 4);
    assert.equal(unmounted.length, 6);
    assert.equal(rmdirs.length, 6);

    // Concurrent bumpGeneration WHILE acquire() is mid-mount must NOT unmount while caller holds refCount > 0
    const raceDir = join(baseDir, 'race-dir');
    mkdirSync(raceDir, { recursive: true });
    let releaseGate;
    mountGate = new Promise(resolve => { releaseGate = resolve; });
    const acqPromise = mgr.acquire({ hostPath: raceDir, readOnly: false });
    await new Promise(r => setTimeout(r, 10));
    mgr.bumpGeneration(raceDir);
    releaseGate();
    const racedEntry = await acqPromise;
    assert.equal(racedEntry.refCount, 1);
    assert.equal(racedEntry.retired, true);
    assert.ok(!unmounted.includes(racedEntry.guestMountPath), 'must not unmount before caller releases');
    mountGate = null;
    mgr.release(racedEntry);
    await mgr.drainRetiring();
    assert.ok(unmounted.includes(racedEntry.guestMountPath), 'unmounts once caller releases');

    // Recreated directory with new inode mounts fresh entry even without bumpGeneration()
    const recDir = join(baseDir, 'recreated');
    mkdirSync(recDir, { recursive: true });
    const e1 = await mgr.acquire({ hostPath: recDir, readOnly: false });
    mgr.release(e1);
    rmSync(recDir, { recursive: true, force: true });
    // Allocate one spacer inode before recreating recDir so Linux ext4/tmpfs bitmap allocator assigns a new ino
    mkdirSync(join(baseDir, 'inode-spacer'), { recursive: true });
    mkdirSync(recDir, { recursive: true });
    const e2 = await mgr.acquire({ hostPath: recDir, readOnly: false });
    assert.notEqual(e1.guestMountPath, e2.guestMountPath);
    mgr.release(e2);
    await mgr.closeAll();
  } finally {
    rmSync(baseDir, { recursive: true, force: true });
  }
});
