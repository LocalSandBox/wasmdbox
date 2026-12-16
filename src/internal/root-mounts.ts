import { posix } from 'node:path';
import type { KernelHandle, Mount } from 'unkernel/node';
import { MachineError } from '../errors.js';
import type { HostRootMount } from '../types.js';
import { GuardedHostFs } from './guarded-host-fs.js';
import { canonicalizeHostPath } from './options.js';

export interface ManagedRootEntry {
  readonly key: string;
  readonly canonicalHostPath: string;
  readonly generation: number;
  readonly guestMountPath: string;
  readonly readOnly: boolean;
  readonly fs: GuardedHostFs;
  readonly mount: Mount;
  refCount: number;
  retired: boolean;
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
  const sorted = [...paths].sort();
  for (let i = 0; i < sorted.length; i++) {
    validateGuestVirtualRoot(sorted[i]!);
    if (i > 0 && sorted[i]!.startsWith(sorted[i - 1]! + '/')) {
      throw new MachineError(
        'INVALID_OPTIONS',
        `Overlapping virtual root mounts are not supported: ${sorted[i - 1]} and ${sorted[i]}`,
      );
    }
  }
}

/**
 * Manages generation-gated 9p host directory mounts (`GuardedHostFs`).
 * Bumping a host path's generation retires existing mounts once in-flight commands finish
 * and mounts a fresh 9p superblock for subsequent commands (bypassing 1s v9fs metadata cache).
 */
export class RootMountManager {
  readonly #vm: KernelHandle;
  #nextMountSeq = 1;
  readonly #rootGenerations = new Map<string, number>();
  readonly #mounts = new Map<string, ManagedRootEntry>();
  readonly #pendingMounts = new Map<string, Promise<ManagedRootEntry>>();

  constructor(vm: KernelHandle) {
    this.#vm = vm;
  }

  get size(): number {
    return this.#mounts.size;
  }

  bumpGeneration(hostPath: string): number {
    const canonical = canonicalizeHostPath(hostPath);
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

  async acquire(config: HostRootMount): Promise<ManagedRootEntry> {
    if (!config || typeof config !== 'object') {
      throw new MachineError('INVALID_OPTIONS', 'HostRootMount must be an object');
    }
    const canonical = canonicalizeHostPath(config.hostPath);
    const readOnly = Boolean(config.readOnly);
    const sortedDeny = [...(config.denyWritePaths ?? [])].sort();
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
      const entry: ManagedRootEntry = {
        key,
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

  release(entry: ManagedRootEntry): void {
    entry.refCount = Math.max(0, entry.refCount - 1);
    if (entry.retired && entry.refCount === 0) {
      void this.#retireMount(entry);
    }
  }

  async closeAll(): Promise<void> {
    for (const entry of [...this.#mounts.values()]) {
      try { await entry.fs.drainWrites(); } catch { /* ignore */ }
      try { entry.fs.close(); } catch { /* ignore */ }
    }
    this.#mounts.clear();
  }

  async #retireMount(entry: ManagedRootEntry): Promise<void> {
    if (!this.#mounts.has(entry.key)) return;
    this.#mounts.delete(entry.key);
    try { await entry.fs.drainWrites(); } catch { /* ignore */ }
    try { await entry.mount.unmount(); } catch { /* ignore */ }
    try { entry.fs.close(); } catch { /* ignore */ }
  }
}
