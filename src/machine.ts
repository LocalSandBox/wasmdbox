import { createHash, randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import { dirname, isAbsolute, posix, resolve } from 'node:path';
import { Duplex, Readable, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import {
  checkSupport,
  createKernel,
  MemoryFs,
  openDisk,
  type BlockDevice,
  type KernelHandle,
  type Mount,
  type Subprocess,
} from 'unkernel/node';
import { CommandError, MachineError, type CommandErrorCode } from './errors.js';
import { acquireDiskLock, ensureSparseDataDisk, type DiskLock } from './internal/disk-lock.js';
import { GuardedHostFs } from './internal/guarded-host-fs.js';
import { createManagedNetBackend, type ManagedNetBackend } from './internal/net-backend.js';
import { ReadOnlyFileFs } from './internal/readonly-file-fs.js';
import type {
  BundledDistroInfo,
  CommandOptions,
  CommandResult,
  CredentialLease,
  ExecOptions,
  GuestConnection,
  HostRootMount,
  MachineOptions,
  MachineProcess,
  MachineStats,
  SecretRuleConfig,
  SpawnOptions,
  ToolPackMount,
} from './types.js';

export const NETWORK_PORT_POLICY_VERSION = 1;
export const DEFAULT_PATH = '/opt/wasmdbox/bin:/opt/packs/bin:/home/user/.local/bin:/usr/local/bin:/usr/bin:/bin';
const PRIVILEGED_PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';
const DEFAULT_OUTPUT_BYTES = 512 * 1024;
const DEFAULT_STARTUP_TIMEOUT_MS = 120_000;
const LARGE_SCRIPT_THRESHOLD_BYTES = 8 * 1024;
const MODULE_DIR = dirname(fileURLToPath(import.meta.url));
const ASSETS_DIR = resolve(MODULE_DIR, '../assets');
const BUNDLED_DISTRO_MANIFEST = resolve(ASSETS_DIR, 'distro-manifest.json');
const BUNDLED_KWDATA_TEMPLATE = resolve(ASSETS_DIR, 'distro/kwdata-32g.kwsparse.gz');

const verifiedFileHashes = new Map<string, string>();

/** Resolve the bundled offline Debian 13 arm64 erofs image and its pinned SHA-256 manifest entry. */
export function resolveBundledDistro(): BundledDistroInfo {
  if (!fs.existsSync(BUNDLED_DISTRO_MANIFEST)) {
    throw new MachineError('IMAGE_INVALID', `Bundled distro manifest not found: ${BUNDLED_DISTRO_MANIFEST}`);
  }
  const raw = JSON.parse(fs.readFileSync(BUNDLED_DISTRO_MANIFEST, 'utf8')) as {
    schemaVersion?: number;
    abiVersion?: string;
    distro?: { file?: string; size?: number; sha256?: string };
  };
  if (
    raw.schemaVersion !== 1 ||
    typeof raw.abiVersion !== 'string' ||
    typeof raw.distro?.file !== 'string' ||
    typeof raw.distro?.sha256 !== 'string' ||
    typeof raw.distro?.size !== 'number'
  ) {
    throw new MachineError('IMAGE_INVALID', `Invalid bundled distro manifest: ${BUNDLED_DISTRO_MANIFEST}`);
  }
  const distroPath = resolve(ASSETS_DIR, raw.distro.file);
  if (!fs.existsSync(distroPath)) {
    throw new MachineError('IMAGE_INVALID', `Bundled distro image not found: ${distroPath}`);
  }
  return {
    distroPath,
    sha256: raw.distro.sha256,
    size: raw.distro.size,
    abiVersion: raw.abiVersion,
  };
}

interface ManagedRootEntry {
  readonly key: string;
  readonly baseKey: string;
  readonly canonicalHostPath: string;
  readonly generation: number;
  readonly guestMountPath: string;
  readonly readOnly: boolean;
  readonly fs: GuardedHostFs;
  readonly mount: Mount;
  refCount: number;
  retired: boolean;
}

interface ManagedPackEntry {
  readonly name: string;
  readonly canonicalHostPath: string;
  readonly sourceMountPath: string;
  readonly guestMountPath: string;
  readonly overlayTarget?: string;
  readonly fs: ReadOnlyFileFs;
  readonly mount: Mount;
}

const VALID_PACK_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;

function validatePackName(name: string): void {
  if (typeof name !== 'string' || !VALID_PACK_NAME.test(name) || name === '.' || name === '..' || name.includes('..')) {
    throw new MachineError('INVALID_OPTIONS', `Invalid pack name: ${name}`);
  }
}

function validateOverlayTarget(target: string): string {
  if (
    typeof target !== 'string' ||
    !target.startsWith('/opt/') ||
    target === '/opt/' ||
    target === '/opt/packs' ||
    target.startsWith('/opt/packs/') ||
    target.endsWith('/') ||
    /[\0\\:,\s]/.test(target) ||
    posix.normalize(target) !== target
  ) {
    throw new MachineError(
      'INVALID_OPTIONS',
      `Invalid overlayTarget "${target}": must be a normalized path under /opt/ (excluding /opt/packs)`,
    );
  }
  return target;
}

function readBundledKwdataSha256(): string | undefined {
  if (!fs.existsSync(BUNDLED_DISTRO_MANIFEST)) return undefined;
  try {
    const raw = JSON.parse(fs.readFileSync(BUNDLED_DISTRO_MANIFEST, 'utf8')) as {
      dataDiskTemplate?: { sha256?: string };
    };
    return typeof raw.dataDiskTemplate?.sha256 === 'string' ? raw.dataDiskTemplate.sha256 : undefined;
  } catch {
    return undefined;
  }
}

type CancellationKind = 'TIMEOUT' | 'ABORTED' | 'KILLED';

function defaultCpus(): number {
  const hostCpus = os.cpus().length || 2;
  return Math.min(4, Math.max(2, Math.floor(hostCpus / 2)));
}

function defaultMemoryMiB(): number {
  const totalGiB = os.totalmem() / (1024 ** 3);
  return totalGiB >= 30 ? 4096 : 2048;
}

async function verifyFileSha256(filePath: string, expectedHex: string, label: string): Promise<void> {
  const st = fs.statSync(filePath);
  const cacheKey = `${filePath}\0${st.size}\0${st.mtimeMs}\0${expectedHex.toLowerCase()}`;
  if (verifiedFileHashes.get(filePath) === cacheKey) return;
  const actual = await new Promise<string>((resolveHash, rejectHash) => {
    const hash = createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', chunk => hash.update(chunk));
    stream.on('error', rejectHash);
    stream.on('end', () => resolveHash(hash.digest('hex')));
  });
  if (actual.toLowerCase() !== expectedHex.toLowerCase()) {
    throw new MachineError(
      'IMAGE_INVALID',
      `${label} SHA-256 mismatch (expected ${expectedHex.slice(0, 12)}..., got ${actual.slice(0, 12)}...)`,
    );
  }
  verifiedFileHashes.set(filePath, cacheKey);
}

function validateGuestVirtualRoot(guestPath: string): string {
  if (
    typeof guestPath !== 'string' ||
    !guestPath.startsWith('/') ||
    guestPath === '/' ||
    guestPath.includes('\0') ||
    guestPath.includes('\\') ||
    guestPath.includes(':') ||
    guestPath.endsWith('/') ||
    posix.normalize(guestPath) !== guestPath
  ) {
    throw new MachineError('INVALID_OPTIONS', `Invalid virtual root path: ${guestPath}`);
  }
  const reserved = ['/bin', '/sbin', '/usr', '/lib', '/lib64', '/etc', '/var', '/opt', '/home', '/dev', '/proc', '/sys', '/run', '/tmp', '/mnt', '/data', '/root'];
  if (reserved.some(r => guestPath === r || guestPath.startsWith(r + '/'))) {
    throw new MachineError('INVALID_OPTIONS', `Virtual root path collides with system directory: ${guestPath}`);
  }
  return guestPath;
}

function validateGuestVirtualRootSet(paths: readonly string[]): void {
  const sorted = [...paths].sort();
  for (let i = 0; i < sorted.length; i++) {
    validateGuestVirtualRoot(sorted[i]!);
    if (i > 0 && sorted[i]!.startsWith(sorted[i - 1]! + '/')) {
      throw new MachineError('INVALID_OPTIONS', `Overlapping virtual root mounts are not supported: ${sorted[i - 1]} and ${sorted[i]}`);
    }
  }
}

function validateEnv(env: Readonly<Record<string, string>> | undefined): void {
  if (!env) return;
  if (typeof env !== 'object' || Array.isArray(env)) {
    throw new MachineError('INVALID_OPTIONS', 'env must be an object');
  }
  for (const [k, v] of Object.entries(env)) {
    if (!k || /[=\0]/.test(k) || typeof v !== 'string' || v.includes('\0')) {
      throw new MachineError('INVALID_OPTIONS', `Invalid env entry: ${k}`);
    }
  }
}

function commandErrorMessage(code: CommandErrorCode): string {
  switch (code) {
    case 'TIMEOUT': return 'Command timed out';
    case 'ABORTED': return 'Command was cancelled';
    case 'KILLED': return 'Command was terminated';
    case 'NON_ZERO_EXIT': return 'Command exited with a nonzero status';
    case 'TERMINATION_FAILED': return 'Command process tree termination could not be confirmed';
    case 'COMMAND_NOT_FOUND': return 'Command not found';
    case 'STDIN_FAILED': return 'Cannot write to command stdin';
  }
}

/**
 * A resident Linux virtual machine powered by pithings/unkernel (inline SMP).
 * Supports per-execution pivot_root mount namespaces, generation-gated 9p host mounts,
 * cgroup v2 process-tree isolation, dynamic L4/MITM credential leases, and 2-step netns+vsock isolation.
 */
export class LinuxMachine {
  readonly #vm: KernelHandle;
  readonly #net: ManagedNetBackend | undefined;
  readonly #caFs: MemoryFs;
  readonly #jobsFs: MemoryFs;
  readonly #disks: BlockDevice[];
  readonly #diskLock: DiskLock | undefined;
  readonly #dataDiskPath: string | undefined;
  readonly #baseEnv: Readonly<Record<string, string>>;
  readonly #memoryMiB: number;
  readonly #cpus: number;
  readonly #startedAt: number;
  readonly #log: (line: string) => void;

  #state: 'booting' | 'ready' | 'draining' | 'closed' | 'failed' = 'ready';
  #failure?: MachineError;
  #closePromise?: Promise<void>;
  #nextMountSeq = 1;
  readonly #rootGenerations = new Map<string, number>();
  readonly #mounts = new Map<string, ManagedRootEntry>();
  readonly #pendingMounts = new Map<string, Promise<ManagedRootEntry>>();
  readonly #packs = new Map<string, ManagedPackEntry>();
  readonly #pendingPacks = new Map<string, Promise<void>>();
  readonly #activeRuns = new Map<string, { cancel: (kind: CancellationKind) => void; done: Promise<void> }>();

  private constructor(init: {
    vm: KernelHandle;
    net: ManagedNetBackend | undefined;
    caFs: MemoryFs;
    jobsFs: MemoryFs;
    disks: BlockDevice[];
    diskLock: DiskLock | undefined;
    dataDiskPath: string | undefined;
    baseEnv: Readonly<Record<string, string>>;
    memoryMiB: number;
    cpus: number;
    log: (line: string) => void;
  }) {
    this.#vm = init.vm;
    this.#net = init.net;
    this.#caFs = init.caFs;
    this.#jobsFs = init.jobsFs;
    this.#disks = init.disks;
    this.#diskLock = init.diskLock;
    this.#dataDiskPath = init.dataDiskPath;
    this.#baseEnv = init.baseEnv;
    this.#memoryMiB = init.memoryMiB;
    this.#cpus = init.cpus;
    this.#startedAt = Date.now();
    this.#log = init.log;

    void this.#vm.exited.then(
      exit => {
        if (this.#state === 'ready') {
          this.#state = 'failed';
          this.#failure = new MachineError(
            'MACHINE_FAILED',
            `Linux machine exited unexpectedly (${exit.kind}, code ${exit.code})`,
          );
          for (const run of this.#activeRuns.values()) run.cancel('KILLED');
        }
      },
      () => {},
    );
  }

  static async boot(options: MachineOptions = {}): Promise<LinuxMachine> {
    if (!options || typeof options !== 'object') {
      throw new MachineError('INVALID_OPTIONS', 'MachineOptions must be an object');
    }
    validateEnv(options.env);
    const startupTimeoutMs = options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS;
    if (options.signal?.aborted) {
      throw new MachineError('STARTUP_ABORTED', 'Machine startup was cancelled');
    }

    const support = await checkSupport();
    if (!support.ok) {
      throw new MachineError('BOOT_FAILED', `Host lacks unkernel runtime support: ${support.problems.join('; ')}`);
    }

    const bundled = options.image?.distroPath ? undefined : resolveBundledDistro();
    const distroPath = resolve(options.image?.distroPath ?? bundled!.distroPath);
    const distroSha256 = options.image?.sha256 ?? bundled?.sha256;
    if (!fs.existsSync(distroPath)) {
      throw new MachineError('IMAGE_INVALID', `Distro image not found: ${distroPath}`);
    }
    if (distroSha256) {
      await verifyFileSha256(distroPath, distroSha256, 'Distro image');
    }

    const memoryMiB = options.resources?.memoryMiB ?? defaultMemoryMiB();
    const cpus = options.resources?.cpus ?? defaultCpus();
    const zram = options.resources?.zram ?? true;
    const log = options.log ?? (() => {});

    let diskLock: DiskLock | undefined;
    const disks: BlockDevice[] = [];
    let netBackend: ManagedNetBackend | undefined;
    let vm: KernelHandle | undefined;

    try {
      let dataDiskPath: string | undefined;
      if (options.dataDisk?.path) {
        dataDiskPath = resolve(options.dataDisk.path);
        diskLock = acquireDiskLock(dataDiskPath);
        if (!fs.existsSync(dataDiskPath)) {
          const templatePath = options.dataDisk.templatePath
            ? resolve(options.dataDisk.templatePath)
            : BUNDLED_KWDATA_TEMPLATE;
          if (!fs.existsSync(templatePath)) {
            throw new MachineError('BOOT_FAILED', `Missing kwdata sparse template: ${templatePath}`);
          }
          if (!options.dataDisk.templatePath) {
            const kwdataSha256 = readBundledKwdataSha256();
            if (kwdataSha256) {
              await verifyFileSha256(templatePath, kwdataSha256, 'Data disk template');
            }
          }
          await ensureSparseDataDisk(dataDiskPath, templatePath);
        }
        disks.push(await openDisk(dataDiskPath));
      }

      for (const roDisk of options.readonlyDisks ?? []) {
        const roPath = resolve(roDisk.path);
        if (!fs.existsSync(roPath)) {
          throw new MachineError('IMAGE_INVALID', `Read-only disk image not found: ${roPath}`);
        }
        if (roDisk.sha256) {
          await verifyFileSha256(roPath, roDisk.sha256, `Read-only disk (${roDisk.guestPath ?? roPath})`);
        }
        disks.push(await openDisk(roPath, { readOnly: true }));
      }

      const caFs = new MemoryFs();
      const jobsFs = new MemoryFs();

      if (options.network !== false) {
        netBackend = await createManagedNetBackend(options.network ?? {}, fatalErr => {
          log(`[wasmdbox:net] fatal: ${fatalErr.message}`);
        });
        caFs.writeFile('/ca-bundle.crt', netBackend.caBundlePem, { mode: 0o444 });
        caFs.writeFile('/node-extra-ca.crt', netBackend.caCertPem, { mode: 0o444 });
      }

      const abortController = new AbortController();
      const onParentAbort = () => abortController.abort();
      options.signal?.addEventListener('abort', onParentAbort, { once: true });
      const timer = setTimeout(() => abortController.abort(), startupTimeoutMs);

      try {
        vm = await createKernel({
          distro: distroPath,
          ...(options.image?.kernelPath ? { kernel: resolve(options.image.kernelPath) } : {}),
          ...(disks.length ? { disks } : {}),
          ...(netBackend ? { net: netBackend.backend } : {}),
          mounts: {
            ...(netBackend ? { '/run/wasmdbox/ca': { fs: caFs, readOnly: true } } : {}),
            '/run/wasmdbox/jobs': { fs: jobsFs, readOnly: true },
          },
          memoryMiB,
          cpus,
          zram,
          worker: false,
          signal: abortController.signal,
          log,
        });

        // Probe kwtty + kw-init readiness before resolving boot().
        const probe = await vm.exec('/bin/true', [], {
          user: 'root',
          timeout: Math.max(5_000, startupTimeoutMs),
          signal: abortController.signal,
        });
        if (probe.exitCode !== 0) {
          throw new MachineError('BOOT_FAILED', `Guest readiness probe exited with code ${probe.exitCode}`);
        }
      } catch (err) {
        if (options.signal?.aborted) {
          throw new MachineError('STARTUP_ABORTED', 'Machine startup was cancelled', { cause: err });
        }
        if (abortController.signal.aborted) {
          throw new MachineError('STARTUP_TIMEOUT', `Machine startup timed out after ${startupTimeoutMs}ms`, { cause: err });
        }
        if (err instanceof MachineError) throw err;
        throw new MachineError('BOOT_FAILED', `Failed to boot unkernel Linux machine: ${(err as Error).message}`, { cause: err });
      } finally {
        clearTimeout(timer);
        options.signal?.removeEventListener('abort', onParentAbort);
      }

      const machine = new LinuxMachine({
        vm,
        net: netBackend,
        caFs,
        jobsFs,
        disks,
        diskLock,
        dataDiskPath,
        baseEnv: Object.freeze({ ...(options.env ?? {}) }),
        memoryMiB: vm.memoryMiB,
        cpus: vm.stats().cpus,
        log,
      });

      if (options.packs?.length) {
        try {
          const overlayTargets = new Set<string>();
          for (const pack of options.packs) {
            if (pack.overlayTarget) {
              overlayTargets.add(validateOverlayTarget(pack.overlayTarget));
              await machine.#mountPackInternal(pack, false);
            } else {
              await machine.mountPack(pack);
            }
          }
          for (const target of overlayTargets) {
            await machine.#syncOverlayTarget(target);
          }
        } catch (err) {
          await machine.close().catch(() => {});
          throw err;
        }
      }

      return machine;
    } catch (error) {
      if (vm) await vm.stop().catch(() => {});
      if (netBackend) await netBackend.close().catch(() => {});
      for (const disk of disks) {
        try { (disk as BlockDevice & { close?(): void }).close?.(); } catch { /* ignore */ }
      }
      diskLock?.release();
      throw error;
    }
  }

  /**
   * Notify the machine that host tools mutated files under hostPath.
   * The next command referencing hostPath automatically mounts a fresh 9p superblock,
   * guaranteeing zero stale 1-second metatimeout dentry/page cache in the guest.
   */
  bumpRootGeneration(hostPath: string): number {
    const canonical = this.#canonicalize(hostPath);
    const next = (this.#rootGenerations.get(canonical) ?? 1) + 1;
    this.#rootGenerations.set(canonical, next);
    for (const entry of this.#mounts.values()) {
      if (entry.canonicalHostPath === canonical && entry.generation < next) {
        entry.retired = true;
        if (entry.refCount === 0) {
          void this.#retireMount(entry);
        }
      }
    }
    return next;
  }

  /**
   * Hot-mount an independent read-only EROFS tool pack via loop device without rebooting.
   * - Standalone (no overlayTarget): mounts at /opt/packs/<name> and links bin/* into /opt/packs/bin.
   * - Overlay-merged (with overlayTarget, e.g. '/opt/wasmdbox'): loop-mounts under /run/wasmdbox/pack-mnt/<name>
   *   and logically merges all packs sharing that overlayTarget via read-only Linux overlayfs.
   */
  async mountPack(pack: ToolPackMount): Promise<void> {
    await this.#mountPackInternal(pack, true);
  }

  async #mountPackInternal(pack: ToolPackMount, syncOverlay: boolean): Promise<void> {
    this.#assertReady();
    if (!pack || typeof pack !== 'object') {
      throw new MachineError('INVALID_OPTIONS', 'ToolPackMount must be an object');
    }
    validatePackName(pack.name);
    const overlayTarget = pack.overlayTarget !== undefined ? validateOverlayTarget(pack.overlayTarget) : undefined;
    if (typeof pack.path !== 'string' || !pack.path) {
      throw new MachineError('INVALID_OPTIONS', `Pack ${pack.name} requires a non-empty path`);
    }
    const resolvedPath = resolve(pack.path);
    if (!fs.existsSync(resolvedPath)) {
      throw new MachineError('IMAGE_INVALID', `Pack image not found (${pack.name}): ${resolvedPath}`);
    }
    const canonical = this.#canonicalize(resolvedPath);

    const existing = this.#packs.get(pack.name);
    if (existing) {
      if (existing.canonicalHostPath === canonical && existing.overlayTarget === overlayTarget) return;
      throw new MachineError(
        'INVALID_OPTIONS',
        `Pack "${pack.name}" is already mounted with different settings; call unmountPack() first`,
      );
    }

    const inflight = this.#pendingPacks.get(pack.name);
    if (inflight) {
      await inflight;
      const mounted = this.#packs.get(pack.name);
      if (mounted?.canonicalHostPath === canonical && mounted?.overlayTarget === overlayTarget) return;
      throw new MachineError('INVALID_OPTIONS', `Pack "${pack.name}" is already mounted with different settings`);
    }

    const work = (async () => {
      if (pack.sha256) {
        await verifyFileSha256(canonical, pack.sha256, `Tool pack (${pack.name})`);
      }
      this.#assertReady();
      const sourceMountPath = `/run/wasmdbox/pack-src/${pack.name}`;
      const guestMountPath = overlayTarget ? `/run/wasmdbox/pack-mnt/${pack.name}` : `/opt/packs/${pack.name}`;
      const fileFs = new ReadOnlyFileFs(canonical, 'pack.erofs');
      let srcMount: Mount | undefined;
      let loopMounted = false;
      try {
        srcMount = await this.#vm.mount(sourceMountPath, fileFs, { readOnly: true });
        const mountScript = overlayTarget
          ? [
              'set -eu',
              'src="$1"',
              'dst="$2"',
              'mkdir -p "$dst"',
              'mount -t erofs -o loop,ro "$src" "$dst"',
            ].join('\n')
          : [
              'set -eu',
              'src="$1"',
              'dst="$2"',
              'mkdir -p "$dst" /opt/packs/bin',
              'mount -t erofs -o loop,ro "$src" "$dst"',
              'if [ -d "$dst/bin" ]; then',
              '  for f in "$dst/bin"/*; do',
              '    [ -e "$f" ] || continue',
              '    ln -sf "$f" "/opt/packs/bin/$(basename "$f")"',
              '  done',
              'fi',
              'if [ -x "$dst/bin/node" ] && [ ! -e /usr/local/bin/node ]; then',
              '  ln -sf /opt/packs/bin/node /usr/local/bin/node',
              'fi',
            ].join('\n');
        const res = await this.#vm.exec(
          '/bin/sh',
          ['-c', mountScript, 'wasmdbox-pack', `${sourceMountPath}/pack.erofs`, guestMountPath],
          { user: 'root', cwd: '/', timeout: 15_000 },
        );
        if (res.exitCode !== 0) {
          throw new Error(res.stderr.trim() || `mount exited with code ${res.exitCode}`);
        }
        loopMounted = true;
        this.#packs.set(pack.name, {
          name: pack.name,
          canonicalHostPath: canonical,
          sourceMountPath,
          guestMountPath,
          ...(overlayTarget ? { overlayTarget } : {}),
          fs: fileFs,
          mount: srcMount,
        });
        if (overlayTarget && syncOverlay) {
          await this.#syncOverlayTarget(overlayTarget);
        }
      } catch (err) {
        this.#packs.delete(pack.name);
        if (loopMounted) {
          await this.#vm.exec('/bin/sh', ['-c', 'umount "$1" 2>/dev/null || umount -l "$1" 2>/dev/null || true; rmdir "$1" 2>/dev/null || true', 'wasmdbox-pack-rb', guestMountPath], {
            user: 'root',
            cwd: '/',
            timeout: 5_000,
          }).catch(() => {});
        }
        if (srcMount) await srcMount.unmount().catch(() => {});
        fileFs.close();
        if (err instanceof MachineError) throw err;
        throw new MachineError('MOUNT_FAILED', `Failed to mount pack "${pack.name}": ${(err as Error).message}`, { cause: err });
      }
    })();

    this.#pendingPacks.set(pack.name, work);
    try {
      await work;
    } finally {
      this.#pendingPacks.delete(pack.name);
    }
  }

  /**
   * Synchronize a shared read-only overlayTarget (e.g. '/opt/wasmdbox') across all loop-mounted
   * packs assigned to it: 0 packs -> unmounted, 1 pack -> read-only bind, >=2 packs -> read-only overlayfs.
   */
  async #syncOverlayTarget(target: string): Promise<void> {
    const members = [...this.#packs.values()].filter(p => p.overlayTarget === target);
    // Later-mounted packs take higher precedence in overlayfs lowerdir (leftmost = highest priority).
    const lowers = members.map(m => m.guestMountPath).reverse();
    const script = [
      'set -eu',
      'target="$1"',
      'shift',
      'mkdir -p "$target"',
      'while mountpoint -q "$target" 2>/dev/null; do',
      '  umount "$target" 2>/dev/null || umount -l "$target" 2>/dev/null || break',
      'done',
      'if [ "$#" -eq 1 ]; then',
      '  mount --bind "$1" "$target"',
      '  mount -o remount,ro,bind "$target"',
      'elif [ "$#" -ge 2 ]; then',
      '  lower="$1"',
      '  shift',
      '  for p in "$@"; do lower="$lower:$p"; done',
      '  mount -t overlay overlay -o "ro,lowerdir=$lower" "$target"',
      'fi',
    ].join('\n');
    const res = await this.#vm.exec('/bin/sh', ['-c', script, 'wasmdbox-overlay', target, ...lowers], {
      user: 'root',
      cwd: '/',
      timeout: 15_000,
    });
    if (res.exitCode !== 0) {
      throw new MachineError(
        'MOUNT_FAILED',
        `Failed to sync overlay target "${target}": ${res.stderr.trim() || `exit ${res.exitCode}`}`,
      );
    }
  }

  /** Unmount a previously loop-mounted tool pack and refresh its overlayTarget or /opt/packs/bin symlinks. */
  async unmountPack(name: string): Promise<void> {
    this.#assertReady();
    validatePackName(name);
    const entry = this.#packs.get(name);
    if (!entry) return;
    this.#packs.delete(name);
    if (entry.overlayTarget) {
      await this.#syncOverlayTarget(entry.overlayTarget).catch(() => {});
    }
    const unmountScript = entry.overlayTarget
      ? [
          'set -eu',
          'dst="$1"',
          'umount "$dst" 2>/dev/null || umount -l "$dst" 2>/dev/null || true',
          'rmdir "$dst" 2>/dev/null || true',
        ].join('\n')
      : [
          'set -eu',
          'dst="$1"',
          'if [ -d /opt/packs/bin ]; then',
          '  for link in /opt/packs/bin/*; do',
          '    [ -L "$link" ] || continue',
          '    target="$(readlink "$link" 2>/dev/null || true)"',
          '    case "$target" in "$dst"/bin/*) rm -f "$link" ;; esac',
          '  done',
          'fi',
          'if [ -L /usr/local/bin/node ] && [ ! -e /opt/packs/bin/node ]; then rm -f /usr/local/bin/node; fi',
          'umount "$dst" 2>/dev/null || umount -l "$dst" 2>/dev/null || true',
          'rmdir "$dst" 2>/dev/null || true',
        ].join('\n');
    try {
      await this.#vm.exec('/bin/sh', ['-c', unmountScript, 'wasmdbox-unpack', entry.guestMountPath], {
        user: 'root',
        cwd: '/',
        timeout: 10_000,
      });
    } catch { /* ignore */ }
    try { await entry.mount.unmount(); } catch { /* ignore */ }
    try { entry.fs.close(); } catch { /* ignore */ }
  }

  mountedPacks(): readonly string[] {
    return [...this.#packs.keys()];
  }

  grantCredentials(
    secrets: Readonly<Record<string, SecretRuleConfig>>,
    options?: { ttlMs?: number },
  ): CredentialLease {
    this.#assertReady();
    if (!this.#net) {
      throw new MachineError('INVALID_OPTIONS', 'Cannot grant credentials when networking is disabled');
    }
    return this.#net.grantCredentials(secrets, options);
  }

  async exec(argv: readonly string[], options: ExecOptions = {}): Promise<CommandResult> {
    const { stdin, ...rest } = options;
    if (stdin !== undefined && typeof stdin !== 'string' && !(stdin instanceof Uint8Array)) {
      throw new MachineError('INVALID_OPTIONS', 'stdin must be string or Uint8Array');
    }
    const child = await this.spawn(argv, {
      ...rest,
      stdin: stdin === undefined ? 'closed' : 'pipe',
      rawBinaryStdout: false,
    });
    // Drain Readable streams so wait() completes even when caller only awaits exec().
    child.stdout.resume();
    child.stderr.resume();
    if (stdin !== undefined && child.stdin) {
      child.stdin.end(typeof stdin === 'string' ? Buffer.from(stdin, 'utf8') : Buffer.from(stdin));
    }
    return child.wait();
  }

  async spawn(argv: readonly string[], options: SpawnOptions = {}): Promise<MachineProcess> {
    this.#assertReady();
    if (!Array.isArray(argv) || argv.length === 0 || argv.some(a => typeof a !== 'string' || a.includes('\0')) || !argv[0]) {
      throw new MachineError('INVALID_OPTIONS', 'argv must be a nonempty array of strings without NUL bytes');
    }
    validateEnv(options.env);
    if (options.signal?.aborted) {
      throw new CommandError('ABORTED', commandErrorMessage('ABORTED'));
    }

    if (options.memoryMaxBytes !== undefined && (!Number.isSafeInteger(options.memoryMaxBytes) || options.memoryMaxBytes <= 0)) {
      throw new MachineError('INVALID_OPTIONS', 'memoryMaxBytes must be a positive safe integer');
    }
    if (options.pidsMax !== undefined && (!Number.isSafeInteger(options.pidsMax) || options.pidsMax <= 0)) {
      throw new MachineError('INVALID_OPTIONS', 'pidsMax must be a positive safe integer');
    }
    if (options.timeoutMs !== undefined && (!Number.isSafeInteger(options.timeoutMs) || options.timeoutMs <= 0)) {
      throw new MachineError('INVALID_OPTIONS', 'timeoutMs must be a positive safe integer');
    }

    const runId = randomBytes(12).toString('hex');
    const rawBinaryStdout = options.rawBinaryStdout === true;
    const outputBytes =
      options.outputBytes === null
        ? null
        : options.outputBytes ?? DEFAULT_OUTPUT_BYTES;
    if (outputBytes !== null && (!Number.isSafeInteger(outputBytes) || outputBytes < 0)) {
      throw new MachineError('INVALID_OPTIONS', 'outputBytes must be a non-negative safe integer or null');
    }

    const requestedRoots = options.roots ?? {};
    validateGuestVirtualRootSet(Object.keys(requestedRoots));

    let cancelKind: CancellationKind | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let activeSub: Subprocess | undefined;
    let resolvePendingDone: (() => void) | undefined;
    const pendingDone = new Promise<void>(resolve => { resolvePendingDone = resolve; });

    const triggerCancel = (kind: CancellationKind) => {
      if (cancelKind) return;
      cancelKind = kind;
      if (timer) clearTimeout(timer);
      if (activeSub) {
        try { activeSub.kill('SIGTERM'); } catch { /* ignore */ }
        void this.#runCleanup(runId, 5_000).catch(() => {});
      }
    };

    const onAbort = () => triggerCancel('ABORTED');
    options.signal?.addEventListener('abort', onAbort, { once: true });
    if (options.timeoutMs !== undefined) {
      timer = setTimeout(() => triggerCancel('TIMEOUT'), options.timeoutMs);
    }

    // Register run BEFORE first async operation so close()/abort/timeout never miss pending runs.
    this.#activeRuns.set(runId, { cancel: triggerCancel, done: pendingDone });

    const cleanupBeforeLaunch = (
      bindings: Array<{ entry: ManagedRootEntry }>,
      lease?: CredentialLease,
      jobFile?: string,
    ) => {
      if (timer) clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      lease?.revoke();
      if (jobFile) {
        try { this.#jobsFs.rm(jobFile, { force: true }); } catch { /* ignore */ }
      }
      for (const b of bindings) this.#releaseRoot(b.entry);
      this.#activeRuns.delete(runId);
      resolvePendingDone?.();
    };

    // 1. Acquire generation-current 9p mounts for requested virtual roots.
    const rootBindings: Array<{ virtualPath: string; entry: ManagedRootEntry; readOnly: boolean; omittedBefore: number }> = [];
    try {
      for (const [virtualPath, config] of Object.entries(requestedRoots)) {
        const entry = await this.#acquireRoot(config);
        rootBindings.push({
          virtualPath,
          entry,
          readOnly: Boolean(config.readOnly),
          omittedBefore: entry.fs.entriesOmitted,
        });
      }
      if (cancelKind) {
        throw new CommandError(cancelKind, commandErrorMessage(cancelKind));
      }
      this.#assertReady();
    } catch (err) {
      cleanupBeforeLaunch(rootBindings);
      throw err;
    }

    // 2. Mint ephemeral exec-scoped credential lease if options.secrets provided.
    let execLease: CredentialLease | undefined;
    try {
      if (options.secrets && Object.keys(options.secrets).length > 0) {
        if (!this.#net) {
          throw new MachineError('INVALID_OPTIONS', 'Cannot attach secrets when networking is disabled');
        }
        execLease = this.#net.grantCredentials(options.secrets);
      }
    } catch (err) {
      cleanupBeforeLaunch(rootBindings);
      throw err;
    }

    // 3. Prepare large script via MemoryFs job file if argv exceeds safe TTY_MAX_PAYLOAD margin.
    let jobFileName: string | undefined;
    let effectiveArgv = [...argv];
    const totalArgvBytes = effectiveArgv.reduce((sum, s) => sum + Buffer.byteLength(s, 'utf8') + 1, 0);
    if (
      effectiveArgv.length === 3 &&
      (effectiveArgv[0] === 'bash' || effectiveArgv[0] === '/bin/bash' || effectiveArgv[0] === 'sh' || effectiveArgv[0] === '/bin/sh') &&
      (effectiveArgv[1] === '-c' || effectiveArgv[1] === '-lc') &&
      Buffer.byteLength(effectiveArgv[2]!, 'utf8') > LARGE_SCRIPT_THRESHOLD_BYTES
    ) {
      jobFileName = `/${runId}.sh`;
      this.#jobsFs.writeFile(jobFileName, effectiveArgv[2]!, { mode: 0o444 });
      effectiveArgv = effectiveArgv[1] === '-lc'
        ? [effectiveArgv[0]!, '-l', '/run/wasmdbox/job']
        : [effectiveArgv[0]!, '/run/wasmdbox/job'];
    } else if (totalArgvBytes > 32 * 1024) {
      // General fallback for arbitrarily large non-bash argv via exec JSON runner.
      const runnerScript = `const a=JSON.parse(require('fs').readFileSync('/run/wasmdbox/job','utf8'));const r=require('child_process').spawnSync(a[0],a.slice(1),{stdio:'inherit'});process.exit(r.status??1)`;
      jobFileName = `/${runId}.json`;
      this.#jobsFs.writeFile(jobFileName, JSON.stringify(effectiveArgv), { mode: 0o444 });
      effectiveArgv = ['node', '-e', runnerScript];
    }

    // 4. Construct wasmdbox-enter args and clean guest environment.
    const defaultCwd = Object.hasOwn(requestedRoots, '/workspace') ? '/workspace' : '/home/user';
    const cwd = options.cwd ?? defaultCwd;
    if (!cwd.startsWith('/') || cwd.includes('\0')) {
      cleanupBeforeLaunch(rootBindings, execLease, jobFileName);
      throw new MachineError('INVALID_OPTIONS', `Invalid cwd: ${cwd}`);
    }

    const enterArgs: string[] = ['--run-id', runId, '--cwd', cwd];
    if (options.isolateNetwork) enterArgs.push('--isolate-net');
    if (options.isolateHome) enterArgs.push('--isolate-home');
    if (options.privileged) enterArgs.push('--privileged');
    if (options.shareTmp) enterArgs.push('--share-tmp');
    if (options.memoryMaxBytes !== undefined) enterArgs.push('--memory-max', String(options.memoryMaxBytes));
    if (options.pidsMax !== undefined) enterArgs.push('--pids-max', String(options.pidsMax));
    if (jobFileName) enterArgs.push('--script-file', `/run/wasmdbox/jobs${jobFileName}`);
    for (const b of rootBindings) {
      enterArgs.push('--bind', `${b.entry.guestMountPath}:${b.virtualPath}:${b.readOnly ? 'ro' : 'rw'}`);
    }
    enterArgs.push('--', ...effectiveArgv);

    const guestEnv: Record<string, string> = {
      PATH: options.privileged ? PRIVILEGED_PATH : DEFAULT_PATH,
      HOME: options.privileged ? '/root' : '/home/user',
      USER: options.privileged ? 'root' : 'user',
      LOGNAME: options.privileged ? 'root' : 'user',
      LANG: 'C.UTF-8',
      ...(options.privileged ? {} : this.#baseEnv),
      ...(options.env ?? {}),
    };
    if (this.#net) {
      Object.assign(guestEnv, this.#net.staticEnv);
      guestEnv.SSL_CERT_FILE = '/run/wasmdbox/ca/ca-bundle.crt';
      guestEnv.NODE_EXTRA_CA_CERTS = '/run/wasmdbox/ca/node-extra-ca.crt';
      guestEnv.REQUESTS_CA_BUNDLE = '/run/wasmdbox/ca/ca-bundle.crt';
      guestEnv.CURL_CA_BUNDLE = '/run/wasmdbox/ca/ca-bundle.crt';
      guestEnv.GIT_SSL_CAINFO = '/run/wasmdbox/ca/ca-bundle.crt';
    }
    for (const lease of options.credentialLeases ?? []) {
      Object.assign(guestEnv, lease.env);
    }
    if (execLease) {
      Object.assign(guestEnv, execLease.env);
    }

    // 5. Spawn inside unkernel via root kwtty -> wasmdbox-enter.
    let sub: Subprocess;
    try {
      if (cancelKind) {
        throw new CommandError(cancelKind, commandErrorMessage(cancelKind));
      }
      this.#assertReady();
      sub = await this.#vm.spawn('/usr/libexec/wasmdbox-enter', enterArgs, {
        user: 'root',
        cwd: '/',
        env: guestEnv,
        pty: false,
      });
      activeSub = sub;
      if (cancelKind) {
        try { sub.kill('SIGTERM'); } catch { /* ignore */ }
        void this.#runCleanup(runId, 5_000).catch(() => {});
      }
    } catch (err) {
      cleanupBeforeLaunch(rootBindings, execLease, jobFileName);
      if (err instanceof CommandError || err instanceof MachineError) throw err;
      throw new MachineError('MACHINE_FAILED', `Failed to spawn guest process: ${(err as Error).message}`, { cause: err });
    }

    const stdoutStream = new Readable({ read() {} });
    const stderrStream = new Readable({ read() {} });
    const stdinWriter = sub.stdin.getWriter();
    let stdinClosed = false;

    const closeStdin = async () => {
      if (stdinClosed) return;
      stdinClosed = true;
      try { await stdinWriter.close(); } catch { /* ignore */ }
    };

    let stdinNode: Writable | null = null;
    if (options.stdin === 'pipe') {
      stdinNode = new Writable({
        write(chunk: Buffer | string, _enc, callback) {
          const payload = typeof chunk === 'string' ? chunk : new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
          stdinWriter.write(payload).then(() => callback(), err => callback(err as Error));
        },
        final(callback) {
          closeStdin().then(() => callback(), err => callback(err as Error));
        },
        destroy(_err, callback) {
          closeStdin().then(() => callback(null), () => callback(null));
        },
      });
      stdinNode.on('error', () => {});
    } else {
      void closeStdin();
    }

    // Drain stdout and stderr concurrently with bounded capture + continuous draining.
    const stdoutCap = rawBinaryStdout ? null : outputBytes;
    const stderrCap = outputBytes ?? DEFAULT_OUTPUT_BYTES;
    const stdoutPromise = drainStream(sub.stdout, stdoutStream, stdoutCap, rawBinaryStdout);
    const stderrPromise = drainStream(sub.stderr, stderrStream, stderrCap, false);

    const finishedPromise = (async (): Promise<CommandResult> => {
      let endedExitCode = -1;
      let terminationFailed = false;
      try {
        // Wait for the root guest process to exit FIRST, then immediately invoke cgroup.kill
        // BEFORE awaiting stdout/stderr EOF so background children inheriting stdout/stderr
        // (e.g. `sleep 1e6 &`) are killed and do not hang wait() indefinitely.
        const endState = await sub.ended;
        endedExitCode = endState.type === 'exit' ? endState.code : -1;

        const cleanupCode = await this.#runCleanup(runId, 5_000);
        if (cleanupCode !== 0) {
          terminationFailed = true;
        }

        const [outCap, errCap] = await Promise.all([stdoutPromise, stderrPromise]);

        let hostEntriesOmitted = 0;
        for (const b of rootBindings) {
          hostEntriesOmitted += Math.max(0, b.entry.fs.entriesOmitted - b.omittedBefore);
        }

        const result: CommandResult = {
          exitCode: endedExitCode,
          stdout: outCap.text,
          stderr: errCap.text,
          stdoutTruncated: outCap.truncated,
          stderrTruncated: errCap.truncated,
          ...(hostEntriesOmitted > 0 ? { hostEntriesOmitted } : {}),
        };

        if (terminationFailed) {
          throw new CommandError('TERMINATION_FAILED', commandErrorMessage('TERMINATION_FAILED'), result);
        }
        if (cancelKind) {
          throw new CommandError(cancelKind, commandErrorMessage(cancelKind), result);
        }
        if (endedExitCode === 127 && outCap.text === '' && errCap.text.includes('wasmdbox-enter: exec(')) {
          throw new CommandError('COMMAND_NOT_FOUND', commandErrorMessage('COMMAND_NOT_FOUND'), result);
        }
        if (options.check && endedExitCode !== 0) {
          throw new CommandError('NON_ZERO_EXIT', commandErrorMessage('NON_ZERO_EXIT'), result);
        }
        return result;
      } catch (err) {
        if (!(err instanceof CommandError)) {
          // Ensure cgroup cleanup still runs if sub.ended rejected.
          const cleanupCode = await this.#runCleanup(runId, 5_000);
          if (cleanupCode !== 0) {
            throw new CommandError('TERMINATION_FAILED', commandErrorMessage('TERMINATION_FAILED'));
          }
        }
        throw err;
      } finally {
        if (timer) clearTimeout(timer);
        options.signal?.removeEventListener('abort', onAbort);
        await closeStdin();
        stdinNode?.destroy();
        execLease?.revoke();
        if (jobFileName) {
          try { this.#jobsFs.rm(jobFileName, { force: true }); } catch { /* ignore */ }
        }
        for (const b of rootBindings) this.#releaseRoot(b.entry);
        this.#activeRuns.delete(runId);
        resolvePendingDone?.();
      }
    })();

    return Object.freeze({
      runId,
      stdout: stdoutStream,
      stderr: stderrStream,
      stdin: stdinNode,
      wait: () => finishedPromise,
      kill: async () => {
        triggerCancel('KILLED');
        try {
          await finishedPromise;
        } catch (err) {
          if (err instanceof CommandError && err.code !== 'TERMINATION_FAILED') return;
          throw err;
        }
      },
    });
  }

  /** Connect to a guest TCP port on 127.0.0.1 over vsock (for Web previews & WebSocket HMR). */
  async connect(port: number): Promise<GuestConnection> {
    this.#assertReady();
    const socket = await this.#vm.connect(port);
    const stream = Duplex.from({ readable: socket.readable, writable: socket.writable });
    return {
      stream,
      close() {
        stream.destroy();
        void socket.close().catch(() => {});
      },
    };
  }

  /** Make an HTTP/1.1 request to a server listening on guest 127.0.0.1:<port>. */
  async fetch(url: string | URL, init?: RequestInit): Promise<Response> {
    this.#assertReady();
    return this.#vm.fetch(url, init);
  }

  /**
   * Mark the Debian overlayfs system layer for discard on next reboot (`kw-overlay discard`).
   * Because /home/user is bind-mounted from /data/home/user outside the overlay upper directory,
   * user personal files and dotfiles survive this reset intact.
   */
  async resetSystemOverlay(): Promise<void> {
    this.#assertReady();
    const res = await this.#vm.exec('/usr/sbin/kw-overlay', ['discard'], {
      user: 'root',
      timeout: 10_000,
    });
    if (res.exitCode !== 0) {
      throw new MachineError('MACHINE_FAILED', `kw-overlay discard failed: ${res.stderr}`);
    }
  }

  stats(): MachineStats {
    let dataDiskBytes: number | undefined;
    if (this.#dataDiskPath) {
      try {
        // st_blocks * 512 reflects actual sparse disk allocation on POSIX.
        const st = fs.statSync(this.#dataDiskPath);
        dataDiskBytes = typeof st.blocks === 'number' ? st.blocks * 512 : st.size;
      } catch { /* ignore */ }
    }
    return {
      state: this.#state,
      memoryMiB: this.#memoryMiB,
      cpus: this.#cpus,
      activeRuns: this.#activeRuns.size,
      mountedRoots: this.#mounts.size,
      mountedPacks: this.#packs.size,
      uptimeMs: Date.now() - this.#startedAt,
      hostRssBytes: process.memoryUsage().rss,
      ...(dataDiskBytes !== undefined ? { dataDiskBytes } : {}),
    };
  }

  close(): Promise<void> {
    if (this.#closePromise) return this.#closePromise;
    this.#closePromise = this.#close();
    return this.#closePromise;
  }

  async #close(): Promise<void> {
    if (this.#state === 'closed') return;
    this.#state = 'draining';

    // 1. Cancel all active commands and wait briefly for cgroup drain.
    for (const run of this.#activeRuns.values()) run.cancel('KILLED');
    await Promise.race([
      Promise.allSettled([...this.#activeRuns.values()].map(r => r.done)),
      new Promise(r => setTimeout(r, 3_000)),
    ]);

    // 2. Gracefully sync & poweroff guest so ext4 kwdata remounts read-only cleanly.
    try {
      await Promise.race([
        this.#vm.sync({ timeout: 3_000 }),
        new Promise(r => setTimeout(r, 3_500)),
      ]);
      await Promise.race([
        this.#vm.exec('/usr/local/sbin/poweroff', [], { user: 'root', timeout: 2_000 }).catch(() => {}),
        new Promise(r => setTimeout(r, 2_500)),
      ]);
      await Promise.race([this.#vm.exited, new Promise(r => setTimeout(r, 4_000))]);
    } catch { /* fall through to stop */ }

    try {
      await this.#vm.stop();
    } catch { /* ignore */ }

    // 3. Drain and close all GuardedHostFs mounts, mounted packs, network backend, disks, and exclusive disk lock.
    for (const entry of [...this.#mounts.values()]) {
      try { await entry.fs.drainWrites(); } catch { /* ignore */ }
      try { entry.fs.close(); } catch { /* ignore */ }
    }
    this.#mounts.clear();

    for (const pack of [...this.#packs.values()]) {
      try { pack.fs.close(); } catch { /* ignore */ }
    }
    this.#packs.clear();

    if (this.#net) {
      await this.#net.close().catch(() => {});
    }
    for (const disk of this.#disks) {
      try { disk.flush?.(); } catch { /* ignore */ }
      try { (disk as BlockDevice & { close?(): void }).close?.(); } catch { /* ignore */ }
    }
    this.#diskLock?.release();
    this.#state = 'closed';
  }

  #assertReady(): void {
    if (this.#failure) throw this.#failure;
    if (this.#state !== 'ready') {
      throw new MachineError('MACHINE_CLOSED', `Linux machine is not ready (state: ${this.#state})`);
    }
  }

  #canonicalize(hostPath: string): string {
    if (!isAbsolute(hostPath)) hostPath = resolve(hostPath);
    return process.platform === 'win32' ? fs.realpathSync.native(hostPath) : fs.realpathSync(hostPath);
  }

  async #acquireRoot(config: HostRootMount): Promise<ManagedRootEntry> {
    const canonical = this.#canonicalize(config.hostPath);
    const readOnly = Boolean(config.readOnly);
    const sortedDeny = [...(config.denyWritePaths ?? [])].sort();
    const baseKey = JSON.stringify([canonical, readOnly, sortedDeny]);
    const generation = this.#rootGenerations.get(canonical) ?? 1;
    const key = JSON.stringify([canonical, readOnly, sortedDeny, generation]);

    const existing = this.#mounts.get(key);
    if (existing && !existing.retired) {
      existing.refCount++;
      return existing;
    }

    const pending = this.#pendingMounts.get(key);
    if (pending) {
      const entry = await pending;
      entry.refCount++;
      return entry;
    }

    const mounting = (async (): Promise<ManagedRootEntry> => {
      const seq = this.#nextMountSeq++;
      const guestMountPath = `/mnt/wasmdbox/r-${seq}-g${generation}`;
      const guardedFs = new GuardedHostFs({
        hostPath: canonical,
        readOnly,
        denyWritePaths: config.denyWritePaths,
      });
      let mount: Mount;
      try {
        mount = await this.#vm.mount(guestMountPath, guardedFs, { readOnly });
      } catch (err) {
        guardedFs.close();
        throw new MachineError('MOUNT_FAILED', `Failed to hot-mount ${guestMountPath}: ${(err as Error).message}`, { cause: err });
      }

      // Retire older generations of the same root.
      for (const old of this.#mounts.values()) {
        if (old.baseKey === baseKey && old.generation < generation) {
          old.retired = true;
          if (old.refCount === 0) void this.#retireMount(old);
        }
      }

      const currentGen = this.#rootGenerations.get(canonical) ?? 1;
      const entry: ManagedRootEntry = {
        key,
        baseKey,
        canonicalHostPath: canonical,
        generation,
        guestMountPath,
        readOnly,
        fs: guardedFs,
        mount,
        refCount: 0,
        retired: generation < currentGen,
      };
      this.#mounts.set(key, entry);
      return entry;
    })();

    this.#pendingMounts.set(key, mounting);
    try {
      const entry = await mounting;
      entry.refCount++;
      return entry;
    } finally {
      this.#pendingMounts.delete(key);
    }
  }

  #releaseRoot(entry: ManagedRootEntry): void {
    entry.refCount = Math.max(0, entry.refCount - 1);
    if (entry.retired && entry.refCount === 0) {
      void this.#retireMount(entry);
    }
  }

  async #retireMount(entry: ManagedRootEntry): Promise<void> {
    if (!this.#mounts.has(entry.key)) return;
    this.#mounts.delete(entry.key);
    try { await entry.fs.drainWrites(); } catch { /* ignore */ }
    try { await entry.mount.unmount(); } catch { /* ignore */ }
    try { entry.fs.close(); } catch { /* ignore */ }
  }

  async #runCleanup(runId: string, timeoutMs: number): Promise<number> {
    if (this.#state === 'closed') return 0;
    if (this.#state !== 'ready' && this.#state !== 'draining') return -1;
    try {
      const res = await this.#vm.exec(
        '/usr/libexec/wasmdbox-enter',
        ['--cleanup', runId, '--timeout-ms', String(timeoutMs)],
        { user: 'root', cwd: '/', timeout: timeoutMs + 2_000 },
      );
      return res.exitCode ?? -1;
    } catch {
      return -1;
    }
  }
}

async function drainStream(
  source: ReadableStream<Uint8Array>,
  target: Readable,
  maxBytes: number | null,
  rawBinary: boolean,
): Promise<{ text: string; truncated: boolean }> {
  const reader = source.getReader();
  const decoder = rawBinary ? null : new TextDecoder('utf-8', { fatal: false });
  const parts: string[] = [];
  let capturedBytes = 0;
  let truncated = false;

  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;

      if (rawBinary) {
        if (!target.destroyed) target.push(Buffer.from(value));
        continue;
      }

      if (maxBytes === null) {
        if (!target.destroyed) target.push(Buffer.from(value));
        parts.push(decoder!.decode(value, { stream: true }));
        capturedBytes += value.byteLength;
        continue;
      }

      const remaining = maxBytes - capturedBytes;
      if (remaining > 0) {
        const slice = value.byteLength > remaining ? value.subarray(0, remaining) : value;
        if (!target.destroyed) target.push(Buffer.from(slice));
        parts.push(decoder!.decode(slice, { stream: true }));
        capturedBytes += slice.byteLength;
        if (value.byteLength > remaining) truncated = true;
      } else {
        truncated = true;
      }
    }
    if (decoder) {
      const tail = decoder.decode();
      if (tail) parts.push(tail);
    }
  } catch {
    // Stream aborted or closed during teardown.
  } finally {
    try { reader.releaseLock(); } catch { /* ignore */ }
    if (!target.destroyed) target.push(null);
  }
  return { text: parts.join(''), truncated };
}
