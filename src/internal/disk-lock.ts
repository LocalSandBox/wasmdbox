import * as fs from 'node:fs';
import { mkdir, rename, rm } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { createImageFromKwsparse, openDisk, type BlockDevice } from 'unkernel/node';
import { MachineError } from '../errors.js';
import type { MachineDataDiskOptions } from '../types.js';
import { BUNDLED_KWDATA_TEMPLATE, readBundledKwdataSha256, verifyFileSha256 } from './distro-assets.js';

export interface DiskLock {
  readonly path: string;
  release(): void;
}

/**
 * Acquire a cross-process exclusive advisory lock for a persistent data disk.
 * Uses an atomically created sidecar lock file (`O_CREAT | O_EXCL`) with PID liveness verification.
 */
export function acquireDiskLock(diskPath: string): DiskLock {
  const lockPath = `${diskPath}.lock`;
  fs.mkdirSync(dirname(diskPath), { recursive: true });

  const tryCreate = (): number => {
    const fd = fs.openSync(lockPath, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_RDWR, 0o600);
    const payload = JSON.stringify({ pid: process.pid, startedAt: Date.now() }) + '\n';
    fs.writeSync(fd, payload);
    fs.fsyncSync(fd);
    return fd;
  };

  let fd: number;
  try {
    fd = tryCreate();
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'EEXIST') {
      throw new MachineError('DISK_LOCKED', `Failed to lock data disk: ${(error as Error).message}`, { cause: error });
    }
    let stale = false;
    try {
      const raw = fs.readFileSync(lockPath, 'utf8');
      const parsed = JSON.parse(raw) as { pid?: number };
      if (typeof parsed.pid === 'number' && Number.isInteger(parsed.pid) && parsed.pid > 0 && parsed.pid !== process.pid) {
        try {
          process.kill(parsed.pid, 0);
        } catch (killErr) {
          if ((killErr as NodeJS.ErrnoException)?.code === 'ESRCH') {
            stale = true;
          }
        }
      }
    } catch {
      // Unreadable or partially written lock file: treat as actively held.
    }
    if (!stale) {
      throw new MachineError('DISK_LOCKED', `Data disk is already locked by another process: ${diskPath}`);
    }
    try {
      fs.unlinkSync(lockPath);
      fd = tryCreate();
    } catch (retryErr) {
      throw new MachineError('DISK_LOCKED', `Data disk is locked by another process: ${diskPath}`, { cause: retryErr });
    }
  }

  const lockIno = fs.fstatSync(fd, { bigint: true }).ino;
  let released = false;
  return {
    path: lockPath,
    release() {
      if (released) return;
      released = true;
      try {
        const cur = fs.lstatSync(lockPath, { bigint: true });
        if (cur.ino === lockIno) {
          fs.unlinkSync(lockPath);
        }
      } catch { /* ignore */ }
      try { fs.closeSync(fd); } catch { /* ignore */ }
    },
  };
}

/**
 * Materialize a 32 GiB sparse ext4 host file from a gzipped KWSPARS1 template
 * in <20 ms via unkernel's native `createImageFromKwsparse()`, using atomic rename.
 */
export async function ensureSparseDataDisk(diskPath: string, templateGzPath: string): Promise<void> {
  if (fs.existsSync(diskPath)) return;
  await mkdir(dirname(diskPath), { recursive: true });
  const tempPath = `${diskPath}.init-${process.pid}-${Date.now()}.tmp`;
  try {
    const templateBytes = fs.readFileSync(templateGzPath);
    await createImageFromKwsparse(tempPath, templateBytes);
    await rename(tempPath, diskPath);
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => {});
    throw error;
  }
}

/**
 * Lock, initialize from verified `KWSPARS1` template if absent, and open the persistent data disk.
 */
export async function openPreparedDataDisk(
  dataDisk: MachineDataDiskOptions,
): Promise<{ dataDiskPath: string; diskLock: DiskLock; disk: BlockDevice }> {
  const dataDiskPath = resolve(dataDisk.path);
  const diskLock = acquireDiskLock(dataDiskPath);
  try {
    if (!fs.existsSync(dataDiskPath)) {
      const templatePath = dataDisk.templatePath ? resolve(dataDisk.templatePath) : BUNDLED_KWDATA_TEMPLATE;
      if (!fs.existsSync(templatePath)) {
        throw new MachineError('BOOT_FAILED', `Missing kwdata sparse template: ${templatePath}`);
      }
      if (!dataDisk.templatePath) {
        await verifyFileSha256(templatePath, readBundledKwdataSha256(), 'Data disk template');
      }
      await ensureSparseDataDisk(dataDiskPath, templatePath);
    }
    const disk = await openDisk(dataDiskPath);
    return { dataDiskPath, diskLock, disk };
  } catch (error) {
    diskLock.release();
    throw error;
  }
}
