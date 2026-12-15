import * as fs from 'node:fs';
import type { Fs, FsAttr, FsDirEntry, FsFile, FsOpenFlags, FsStatFs } from 'unkernel';

function fsErr(code: string, message: string): NodeJS.ErrnoException {
  return Object.assign(new Error(message), { code });
}

/**
 * Minimal read-only unkernel 9p Fs that exposes a single host file as "/pack.erofs".
 * Prevents exposing sibling files from the host directory while allowing the guest kernel
 * to loop-mount unlimited independent EROFS tool packs without hitting the 16-disk kwblk limit.
 */
export class ReadOnlyFileFs implements Fs {
  readonly #filePath: string;
  readonly #entryName: string;
  readonly #fd: number;
  readonly #stats: fs.BigIntStats;
  #closed = false;

  constructor(filePath: string, entryName = 'pack.erofs') {
    this.#filePath = filePath;
    this.#entryName = entryName;
    const openFlags =
      process.platform === 'win32'
        ? fs.constants.O_RDONLY
        : fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW;
    const fd = fs.openSync(filePath, openFlags);
    try {
      const stats = fs.fstatSync(fd, { bigint: true });
      if (!stats.isFile()) {
        throw fsErr('EINVAL', `Pack image must be a regular file: ${filePath}`);
      }
      this.#fd = fd;
      this.#stats = stats;
    } catch (err) {
      fs.closeSync(fd);
      throw err;
    }
  }

  get filePath(): string {
    return this.#filePath;
  }

  #assertOpen(): void {
    if (this.#closed) throw fsErr('EIO', 'ReadOnlyFileFs is closed');
  }

  #normalize(rawPath: string): string {
    return rawPath.replace(/^\/+/, '').replace(/\/+$/, '');
  }

  #dirAttr(): FsAttr {
    return {
      type: 'dir',
      mode: 0o555,
      size: 4096,
      uid: 0,
      gid: 0,
      nlink: 2,
      atimeMs: Number(this.#stats.atimeMs),
      mtimeMs: Number(this.#stats.mtimeMs),
      ctimeMs: Number(this.#stats.ctimeMs),
      ino: 1n,
      dev: this.#stats.dev,
    };
  }

  #fileAttr(): FsAttr {
    return {
      type: 'file',
      mode: 0o444,
      size: Number(this.#stats.size),
      uid: 0,
      gid: 0,
      nlink: 1,
      atimeMs: Number(this.#stats.atimeMs),
      mtimeMs: Number(this.#stats.mtimeMs),
      ctimeMs: Number(this.#stats.ctimeMs),
      ino: this.#stats.ino === 1n ? 2n : this.#stats.ino,
      dev: this.#stats.dev,
    };
  }

  getattr(path: string): FsAttr {
    this.#assertOpen();
    const rel = this.#normalize(path);
    if (rel === '') return this.#dirAttr();
    if (rel === this.#entryName) return this.#fileAttr();
    throw fsErr('ENOENT', `No such file: ${path}`);
  }

  readdir(path: string): FsDirEntry[] {
    this.#assertOpen();
    if (this.#normalize(path) !== '') throw fsErr('ENOTDIR', `Not a directory: ${path}`);
    return [{ name: this.#entryName, type: 'file', ino: this.#fileAttr().ino }];
  }

  open(path: string, flags: FsOpenFlags): FsFile {
    this.#assertOpen();
    if (flags.write || flags.truncate || flags.append) {
      throw fsErr('EROFS', 'Pack image mount is read-only');
    }
    if (this.#normalize(path) !== this.#entryName) {
      throw fsErr('ENOENT', `No such file: ${path}`);
    }
    let handleClosed = false;
    return {
      read: (offset: number, length: number): Uint8Array => {
        if (handleClosed || this.#closed) throw fsErr('EBADF', 'File handle is closed');
        const buf = Buffer.allocUnsafe(length);
        const bytesRead = fs.readSync(this.#fd, buf, 0, length, offset);
        return new Uint8Array(buf.buffer, buf.byteOffset, bytesRead);
      },
      write: (): number => {
        throw fsErr('EROFS', 'Pack image mount is read-only');
      },
      getattr: (): FsAttr => {
        if (handleClosed || this.#closed) throw fsErr('EBADF', 'File handle is closed');
        return this.#fileAttr();
      },
      setattr: (): void => {
        throw fsErr('EROFS', 'Pack image mount is read-only');
      },
      fsync: (): void => {},
      close: (): void => {
        handleClosed = true;
      },
    };
  }

  create(): FsFile { throw fsErr('EROFS', 'Pack image mount is read-only'); }
  mkdir(): void { throw fsErr('EROFS', 'Pack image mount is read-only'); }
  symlink(): void { throw fsErr('EROFS', 'Pack image mount is read-only'); }
  link(): void { throw fsErr('EROFS', 'Pack image mount is read-only'); }
  remove(): void { throw fsErr('EROFS', 'Pack image mount is read-only'); }
  rename(): void { throw fsErr('EROFS', 'Pack image mount is read-only'); }
  setattr(): void { throw fsErr('EROFS', 'Pack image mount is read-only'); }

  statfs(): FsStatFs {
    const blocks = Math.max(1, Math.ceil(Number(this.#stats.size) / 4096));
    return { blocks, bfree: 0, bavail: 0, files: 2, ffree: 0, bsize: 4096 };
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    try { fs.closeSync(this.#fd); } catch { /* ignore */ }
  }
}
