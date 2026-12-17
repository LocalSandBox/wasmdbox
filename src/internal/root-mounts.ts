import { statSync } from 'node:fs';
import { posix } from 'node:path';
import type { KernelHandle, Mount } from 'unkernel/node';
import { MachineError } from '../errors.js';
import type { HostRootMount } from '../types.js';
import { GuardedHostFs } from './guarded-host-fs.js';
import { canonicalizeHostPath } from './options.js';

export const MAX_VIRTUAL_ROOT_BINDS = 32;
export const MAX_IDLE_ROOT_MOUNTS = 32;
const MAX_GENERATION_HISTORY = 256;

export interface ManagedRootEntry {
  readonly key: string;
  readonly canonicalHostPath: string;
  readonly rootIdentity: string;
  readonly generation: number;
  readonly guestMountPath: string;
  readonly readOnly: boolean;
  readonly fs: GuardedHostFs;
  readonly mount: Mount;
  refCount: number;
  retired: boolean;
}

interface PendingMount {
  readonly canonicalHostPath: string;
  promise: Promise<ManagedRootEntry>;
  waiters: number;
}

const RESERVED_SYSTEM_DIRS = [
  '/bin', '/sbin', '/usr', '/lib', '/lib64', '/etc', '/var', '/opt',
  '/home', '/dev', '/proc', '/sys', '/run', '/tmp', '/mnt', '/data', '/root',
];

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
  if (RESERVED_SYSTEM_DIRS.some(r => guestPath === r || guestPath.startsWith(r + '/'))) {
    throw new MachineError('INVALID_OPTIONS', `Virtual root path collides with system directory: ${guestPath}`);
  }
  return guestPath;
}

export function validateGuestVirtualRootSet(paths: readonly string[]): void {
  if (paths.length > MAX_VIRTUAL_ROOT_BINDS) {
    throw new MachineError(
      'INVALID_OPTIONS',
      `Too many virtual root mounts (${paths.length} > ${MAX_VIRTUAL_ROOT_BINDS})`,
    );
  }
  const seen = new Set<string>();
  const normalized = paths.map(p => validateGuestVirtualRoot(p));
  for (const p of normalized) {
    if (seen.has(p)) {
      throw new MachineError('INVALID_OPTIONS', `Overlapping virtual root mounts are not supported: ${p} and ${p}`);
    }
    seen.add(p);
  }
  for (const p of normalized) {
    const parts = p.split('/').filter(Boolean);
    let prefix = '';
    for (let i = 0; i < parts.length - 1; i++) {
      prefix += `/${parts[i]}`;
      if (seen.has(prefix)) {
        throw new MachineError(
          'INVALID_OPTIONS',
          `Overlapping virtual root mounts are not supported: ${prefix} and ${p}`,
        );
      }
    }
  }
}

/**
 * Manages generation-gated 9p host directory mounts (`GuardedHostFs`) with LRU idle eviction.
 * Bumping a host path's generation (or recreating the host directory with a new inode) retires
 * existing mounts once in-flight commands finish and mounts a fresh 9p superblock.
 */
export class RootMountManager {
  readonly #vm: KernelHandle;
  readonly #maxIdleMounts: number;
  #nextMountSeq = 1;
  readonly #rootGenerations = new Map<string, number>();
  readonly #mounts = new Map<string, ManagedRootEntry>();
  readonly #pendingMounts = new Map<string, PendingMount>();
  readonly #retiring = new Set<Promise<void>>();

  constructor(vm: KernelHandle, maxIdleMounts = MAX_IDLE_ROOT_MOUNTS) {
    this.#vm = vm;
    this.#maxIdleMounts = Math.max(1, maxIdleMounts);
  }

  get size(): number {
    return this.#mounts.size;
  }

  bumpGeneration(hostPath: string): number {
    const canonical = canonicalizeHostPath(hostPath);
    const next = (this.#rootGenerations.get(canonical) ?? 1) + 1;
    this.#rootGenerations.delete(canonical);
    this.#rootGenerations.set(canonical, next);
    for (const entry of [...this.#mounts.values()]) {
      if (entry.canonicalHostPath === canonical && entry.generation < next) {
        entry.retired = true;
        if (entry.refCount === 0) {
          this.#scheduleRetire(entry);
        }
      }
    }
    return next;
  }

  async acquire(config: HostRootMount): Promise<ManagedRootEntry> {
    if (!config || typeof config !== 'object') {
      throw new MachineError('INVALID_OPTIONS', 'HostRootMount must be an object');
    }
    const canonical = canonicalizeHostPath(config.hostPath);
    let rootIdentity: string;
    try {
      const st = statSync(canonical, { bigint: true });
      if (!st.isDirectory()) {
        throw new MachineError('INVALID_OPTIONS', `Host mount path is not a directory: ${canonical}`);
      }
      rootIdentity = `${st.dev}:${st.ino}:${st.birthtimeNs}`;
    } catch (err) {
      if (err instanceof MachineError) throw err;
      throw new MachineError('MOUNT_FAILED', `Failed to stat host mount (${canonical}): ${(err as Error).message}`, {
        cause: err,
      });
    }

    // Retire any cached mounts for the same canonical path whose underlying directory inode changed.
    for (const entry of [...this.#mounts.values()]) {
      if (entry.canonicalHostPath === canonical && entry.rootIdentity !== rootIdentity) {
        entry.retired = true;
        if (entry.refCount === 0) {
          this.#scheduleRetire(entry);
        }
      }
    }

    const readOnly = Boolean(config.readOnly);
    const sortedDeny = [...(config.denyWritePaths ?? [])].sort();
    const generation = this.#rootGenerations.get(canonical) ?? 1;
    const key = JSON.stringify([canonical, rootIdentity, readOnly, sortedDeny, generation]);

    const existing = this.#mounts.get(key);
    if (existing && !existing.retired) {
      existing.refCount++;
      // Touch LRU order.
      this.#mounts.delete(key);
      this.#mounts.set(key, existing);
      return existing;
    }

    const pending = this.#pendingMounts.get(key);
    if (pending) {
      pending.waiters++;
      try {
        return await pending.promise;
      } catch (err) {
        pending.waiters = Math.max(0, pending.waiters - 1);
        throw err;
      }
    }

    const pendingRecord: PendingMount = {
      canonicalHostPath: canonical,
      waiters: 1,
      promise: Promise.resolve(undefined as unknown as ManagedRootEntry),
    };
    pendingRecord.promise = (async (): Promise<ManagedRootEntry> => {
      const seq = this.#nextMountSeq++;
      const guestMountPath = `/mnt/wasmdbox/r-${seq}-g${generation}`;
      let guardedFs: GuardedHostFs;
      try {
        guardedFs = new GuardedHostFs({
          hostPath: canonical,
          readOnly,
          denyWritePaths: config.denyWritePaths,
        });
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code === 'EINVAL' ? 'INVALID_OPTIONS' : 'MOUNT_FAILED';
        throw new MachineError(code, `Failed to initialize host mount (${canonical}): ${(err as Error).message}`, {
          cause: err,
        });
      }
      let mount: Mount;
      try {
        mount = await this.#vm.mount(guestMountPath, guardedFs, { readOnly });
      } catch (err) {
        guardedFs.close();
        throw new MachineError('MOUNT_FAILED', `Failed to hot-mount ${guestMountPath}: ${(err as Error).message}`, {
          cause: err,
        });
      }

      const currentGen = this.#rootGenerations.get(canonical) ?? 1;
      // Reserve all awaiting callers' references BEFORE publishing to #mounts so a concurrent
      // bumpGeneration() or LRU eviction can never unmount an entry before callers receive it.
      const entry: ManagedRootEntry = {
        key,
        canonicalHostPath: canonical,
        rootIdentity,
        generation,
        guestMountPath,
        readOnly,
        fs: guardedFs,
        mount,
        refCount: pendingRecord.waiters,
        retired: generation < currentGen,
      };
      this.#mounts.set(key, entry);
      this.#evictIdleIfNeeded();
      return entry;
    })();

    this.#pendingMounts.set(key, pendingRecord);
    try {
      return await pendingRecord.promise;
    } finally {
      this.#pendingMounts.delete(key);
      this.#pruneGenerationIfUnused(canonical);
    }
  }

  release(entry: ManagedRootEntry): void {
    entry.refCount = Math.max(0, entry.refCount - 1);
    if (entry.refCount === 0) {
      if (entry.retired) {
        this.#scheduleRetire(entry);
      } else {
        this.#evictIdleIfNeeded();
      }
    }
  }

  async drainRetiring(): Promise<void> {
    if (this.#retiring.size === 0) return;
    await Promise.allSettled([...this.#retiring]);
  }

  async closeAll(): Promise<void> {
    await this.drainRetiring();
    for (const entry of [...this.#mounts.values()]) {
      try { await entry.fs.drainWrites(); } catch { /* ignore */ }
      try { entry.fs.close(); } catch { /* ignore */ }
    }
    this.#mounts.clear();
    this.#rootGenerations.clear();
  }

  #evictIdleIfNeeded(): void {
    let idleCount = 0;
    for (const entry of this.#mounts.values()) {
      if (entry.refCount === 0 && !entry.retired) idleCount++;
    }
    if (idleCount <= this.#maxIdleMounts) return;

    let toEvict = idleCount - this.#maxIdleMounts;
    for (const entry of [...this.#mounts.values()]) {
      if (toEvict <= 0) break;
      if (entry.refCount === 0 && !entry.retired) {
        entry.retired = true;
        toEvict--;
        this.#scheduleRetire(entry);
      }
    }
  }

  #scheduleRetire(entry: ManagedRootEntry): void {
    if (!this.#mounts.has(entry.key)) return;
    this.#mounts.delete(entry.key);
    const task = (async () => {
      try { await entry.fs.drainWrites(); } catch { /* ignore */ }
      try { await entry.mount.unmount(); } catch { /* ignore */ }
      try { entry.fs.close(); } catch { /* ignore */ }
      try {
        await this.#vm.exec('/bin/rmdir', [entry.guestMountPath], {
          user: 'root',
          timeout: 3_000,
        });
      } catch {
        /* ignore if guest already shutting down */
      }
      this.#pruneGenerationIfUnused(entry.canonicalHostPath);
    })();
    this.#retiring.add(task);
    void task.finally(() => this.#retiring.delete(task));
  }

  #pruneGenerationIfUnused(_canonical: string): void {
    if (this.#rootGenerations.size <= MAX_GENERATION_HISTORY) return;
    for (const candidate of [...this.#rootGenerations.keys()]) {
      if (this.#rootGenerations.size <= MAX_GENERATION_HISTORY) break;
      let inUse = false;
      for (const entry of this.#mounts.values()) {
        if (entry.canonicalHostPath === candidate) {
          inUse = true;
          break;
        }
      }
      if (inUse) continue;
      for (const pending of this.#pendingMounts.values()) {
        if (pending.canonicalHostPath === candidate) {
          inUse = true;
          break;
        }
      }
      if (!inUse) {
        this.#rootGenerations.delete(candidate);
      }
    }
  }
}
