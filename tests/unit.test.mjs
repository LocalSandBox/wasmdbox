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
