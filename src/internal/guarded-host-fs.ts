import * as fs from 'node:fs';
import { join, sep } from 'node:path';
import type { Fs, FsAttr, FsDirEntry, FsFile, FsOpenFlags, FsSetAttr, FsStatFs } from 'unkernel';

/** Strict relative path policy, also exercisable for Windows rules on non-Windows hosts. */
export function hostRelativePathParts(relative: unknown, windows: boolean): string[] {
  if (
    typeof relative !== 'string' ||
    relative.includes('\0') ||
    relative.includes('\\') ||
    relative.startsWith('/') ||
    relative.split('/').includes('..')
  ) {
    throw fsErr('EPERM', 'Only paths relative to the mount root are allowed');
  }
  const parts = relative.split('/').filter(part => part !== '' && part !== '.');
  if (
    windows &&
    parts.some(
      part =>
        /[\x00-\x1f<>:"|?*]/.test(part) ||
        /[ .]$/.test(part) ||
        /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]|conin\$|conout\$)(?: *\.|$)/i.test(part),
    )
  ) {
    throw fsErr('EPERM', 'Windows device names, streams and ambiguous paths are not supported');
  }
  return parts;
}

function fsErr(code: string, message: string): NodeJS.ErrnoException {
  return Object.assign(new Error(message), { code });
}

function sameFile(a: fs.BigIntStats, b: fs.BigIntStats): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

function stripLeadingSlash(path: string): string {
  return path.startsWith('/') ? path.slice(1) : path;
}

interface GuardedHandle {
  fd: number;
  relPath: string;
  writable: boolean;
  closed: boolean;
}

/**
 * unkernel 9p Fs implementation preserving all wasmdbox security boundaries:
 * - root dev+ino+realpath identity verification (rejects replaced mount roots)
 * - host-enforced readOnly & case-folded denyWritePaths across open/create/mkdir/remove/rename/setattr
 * - rejects symlinks, hard-linked files, special files, Win32 reserved names/ADS/trailing spaces
 * - tracks in-flight mutations and acceptingWrites barrier for clean WorkspaceMutationCoordinator release
 */
export class GuardedHostFs implements Fs {
  readonly #root: string;
  readonly #identity: fs.BigIntStats;
  readonly #readOnly: boolean;
  readonly #denyWritePaths: string[];
  readonly #windows = process.platform === 'win32';
  readonly #handles = new Set<GuardedHandle>();
  #entriesOmitted = 0;
  #inFlightMutations = 0;
  #acceptingWrites = true;
  #closed = false;
  #drainResolvers: Array<() => void> = [];

  constructor(options: {
    hostPath: string;
    readOnly?: boolean;
    denyWritePaths?: readonly string[];
  }) {
    if (!['darwin', 'linux', 'win32'].includes(process.platform) || (!this.#windows && !fs.constants.O_NOFOLLOW)) {
      throw fsErr('ENOTSUP', 'GuardedHostFs supports macOS, Linux, and Windows');
    }
    this.#root = this.#windows ? fs.realpathSync.native(options.hostPath) : fs.realpathSync(options.hostPath);
    this.#identity = fs.lstatSync(this.#root, { bigint: true });
    if (!this.#identity.isDirectory()) throw fsErr('ENOTDIR', 'hostPath must be a directory');
    this.#readOnly = options.readOnly ?? false;
    this.#denyWritePaths = (options.denyWritePaths ?? []).map(p => {
      const parts = hostRelativePathParts(p, this.#windows);
      if (!parts.length || parts.join('/') !== p) {
        throw fsErr('EINVAL', 'denyWritePaths must contain normalized nonempty relative paths');
      }
      return this.#fold(p);
    });
  }

  get rootPath(): string {
    return this.#root;
  }

  get readOnly(): boolean {
    return this.#readOnly;
  }

  get entriesOmitted(): number {
    return this.#entriesOmitted;
  }

  get inFlightMutations(): number {
    return this.#inFlightMutations;
  }

  get openHandleCount(): number {
    return this.#handles.size;
  }

  /** Stop accepting new mutations and wait until all in-flight host writes have finished. */
  async drainWrites(): Promise<void> {
    this.#acceptingWrites = false;
    if (this.#inFlightMutations === 0) return;
    await new Promise<void>(resolve => this.#drainResolvers.push(resolve));
  }

  resumeWrites(): void {
    if (!this.#closed) this.#acceptingWrites = true;
  }

  #beginMutation(): void {
    if (this.#closed || !this.#acceptingWrites) {
      throw fsErr('EPERM', 'Host mount is no longer accepting writes');
    }
    this.#inFlightMutations++;
  }

  #endMutation(): void {
    this.#inFlightMutations = Math.max(0, this.#inFlightMutations - 1);
    if (this.#inFlightMutations === 0 && this.#drainResolvers.length > 0) {
      for (const resolve of this.#drainResolvers.splice(0)) resolve();
    }
  }

  #fold(value: string): string {
    if (process.platform === 'darwin') return value.normalize('NFC').toLowerCase();
    return this.#windows ? value.toLowerCase() : value;
  }

  #checkRoot(): void {
    if (this.#closed) throw fsErr('EIO', 'Host mount is closed');
    const current = fs.lstatSync(this.#root, { bigint: true });
    if (!current.isDirectory() || current.isSymbolicLink() || !sameFile(current, this.#identity)) {
      throw fsErr('EPERM', 'Host mount root was replaced');
    }
  }

  #checkWritable(rawPath: string, includeChildren = false): void {
    if (this.#readOnly || !this.#acceptingWrites) {
      throw fsErr('EROFS', 'Host mount is read-only');
    }
    const rel = stripLeadingSlash(rawPath);
    const folded = this.#fold(hostRelativePathParts(rel, this.#windows).join('/'));
    if (
      this.#denyWritePaths.some(
        denied =>
          folded === denied ||
          folded.startsWith(denied + '/') ||
          (includeChildren && (folded === '' || denied.startsWith(folded + '/'))),
      )
    ) {
      throw fsErr('EPERM', 'Host path is protected from writes');
    }
  }

  #checkRegular(stats: fs.BigIntStats): fs.BigIntStats {
    if (
      stats.isSymbolicLink() ||
      (!stats.isDirectory() && !stats.isFile()) ||
      (stats.isFile() && stats.nlink > 1n)
    ) {
      throw fsErr('EPERM', 'Symlinks, hard-linked files, and special files are not supported');
    }
    return stats;
  }

  #resolvePath(rawPath: string, allowMissing = false): { fullPath: string; relPath: string } {
    const rel = stripLeadingSlash(rawPath);
    const parts = hostRelativePathParts(rel, this.#windows);
    let target = this.#root;
    for (let i = 0; i < parts.length; i++) {
      target = join(target, parts[i]!);
      let stats: fs.BigIntStats;
      try {
        stats = this.#checkRegular(fs.lstatSync(target, { bigint: true }));
      } catch (err) {
        if (allowMissing && i === parts.length - 1 && (err as NodeJS.ErrnoException).code === 'ENOENT') {
          return { fullPath: target, relPath: parts.join('/') };
        }
        throw err;
      }
      if (this.#windows) {
        const canonical = fs.realpathSync.native(target);
        const prefix = this.#root.endsWith(sep) ? this.#root : this.#root + sep;
        if (canonical !== this.#root && !canonical.startsWith(prefix)) {
          throw fsErr('EPERM', 'Resolved path escapes host mount root');
        }
      }
      if (i !== parts.length - 1 && !stats.isDirectory()) {
        throw fsErr('ENOTDIR', 'Parent is not a directory');
      }
    }
    return { fullPath: target, relPath: parts.join('/') };
  }

  #toAttr(stats: fs.BigIntStats): FsAttr {
    this.#checkRegular(stats);
    const isDir = stats.isDirectory();
    const rawMode = Number(stats.mode) & 0o777;
    const mode = this.#windows ? (isDir ? 0o755 : 0o755) : rawMode;
    return {
      type: isDir ? 'dir' : 'file',
      mode,
      size: Number(stats.size),
      uid: 1000,
      gid: 1000,
      nlink: Number(stats.nlink),
      atimeMs: Number(stats.atimeMs),
      mtimeMs: Number(stats.mtimeMs),
      ctimeMs: Number(stats.ctimeMs),
      ino: stats.ino,
      dev: stats.dev,
    };
  }

  #wrapFile(fd: number, relPath: string, writable: boolean): FsFile {
    const handle: GuardedHandle = { fd, relPath, writable, closed: false };
    this.#handles.add(handle);
    const ensureOpen = () => {
      if (handle.closed || this.#closed) throw fsErr('EBADF', 'File handle is closed');
      this.#checkRoot();
      this.#checkRegular(fs.fstatSync(handle.fd, { bigint: true }));
    };
    return {
      read: (offset: number, length: number): Uint8Array => {
        ensureOpen();
        const buf = Buffer.allocUnsafe(length);
        const bytesRead = fs.readSync(handle.fd, buf, 0, length, offset);
        return new Uint8Array(buf.buffer, buf.byteOffset, bytesRead);
      },
      write: (offset: number, data: Uint8Array): number => {
        this.#beginMutation();
        try {
          ensureOpen();
          if (!handle.writable) throw fsErr('EPERM', 'File handle is not writable');
          this.#checkWritable(handle.relPath);
          return fs.writeSync(handle.fd, data, 0, data.byteLength, offset);
        } finally {
          this.#endMutation();
        }
      },
      getattr: (): FsAttr => {
        ensureOpen();
        return this.#toAttr(fs.fstatSync(handle.fd, { bigint: true }));
      },
      setattr: (attr: FsSetAttr): void => {
        this.#beginMutation();
        try {
          ensureOpen();
          this.#checkWritable(handle.relPath);
          if (attr.size !== undefined) fs.ftruncateSync(handle.fd, attr.size);
          if (attr.mode !== undefined && !this.#windows) fs.fchmodSync(handle.fd, attr.mode & 0o777);
          if (attr.atimeMs !== undefined || attr.mtimeMs !== undefined) {
            const cur = fs.fstatSync(handle.fd, { bigint: true });
            const atime = (attr.atimeMs ?? Number(cur.atimeMs)) / 1000;
            const mtime = (attr.mtimeMs ?? Number(cur.mtimeMs)) / 1000;
            fs.futimesSync(handle.fd, atime, mtime);
          }
        } finally {
          this.#endMutation();
        }
      },
      fsync: (): void => {
        ensureOpen();
        if (handle.writable) fs.fsyncSync(handle.fd);
      },
      close: (): void => {
        if (handle.closed) return;
        handle.closed = true;
        this.#handles.delete(handle);
        try { fs.closeSync(handle.fd); } catch { /* ignore */ }
      },
    };
  }

  getattr(path: string): FsAttr {
    this.#checkRoot();
    const { fullPath } = this.#resolvePath(path);
    return this.#toAttr(fs.lstatSync(fullPath, { bigint: true }));
  }

  readdir(path: string): FsDirEntry[] {
    this.#checkRoot();
    const { fullPath } = this.#resolvePath(path);
    const out: FsDirEntry[] = [];
    for (const name of fs.readdirSync(fullPath)) {
      let stats: fs.BigIntStats;
      try {
        stats = fs.lstatSync(join(fullPath, name), { bigint: true });
      } catch {
        this.#entriesOmitted++;
        continue;
      }
      if (
        stats.isSymbolicLink() ||
        (!stats.isDirectory() && !stats.isFile()) ||
        (stats.isFile() && stats.nlink > 1n)
      ) {
        this.#entriesOmitted++;
        continue;
      }
      out.push({ name, type: stats.isDirectory() ? 'dir' : 'file', ino: stats.ino });
    }
    return out;
  }

  open(path: string, flags: FsOpenFlags): FsFile {
    this.#checkRoot();
    const wantWrite = Boolean(flags.write || flags.truncate || flags.append);
    if (wantWrite) this.#beginMutation();
    try {
      if (wantWrite) this.#checkWritable(path);
      const { fullPath, relPath } = this.#resolvePath(path);
      const before = this.#windows ? fs.lstatSync(fullPath, { bigint: true }) : undefined;
      if (before) {
        this.#checkRegular(before);
        if (!before.isFile()) throw fsErr('EISDIR', 'Expected regular file');
      }
      let openFlags =
        flags.read && wantWrite
          ? fs.constants.O_RDWR
          : wantWrite
            ? fs.constants.O_WRONLY
            : fs.constants.O_RDONLY;
      if (flags.append) openFlags |= fs.constants.O_APPEND;
      if (!this.#windows) openFlags |= fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;
      const fd = fs.openSync(fullPath, openFlags);
      try {
        const stats = this.#checkRegular(fs.fstatSync(fd, { bigint: true }));
        if (!stats.isFile()) throw fsErr('EISDIR', 'Expected regular file');
        if (this.#windows && before) {
          this.#checkRoot();
          if (!sameFile(before, stats)) throw fsErr('EPERM', 'Host file changed during open');
        }
        if (flags.truncate) fs.ftruncateSync(fd, 0);
        return this.#wrapFile(fd, relPath, wantWrite);
      } catch (err) {
        fs.closeSync(fd);
        throw err;
      }
    } finally {
      if (wantWrite) this.#endMutation();
    }
  }

  create(path: string, mode: number): FsFile {
    this.#checkRoot();
    this.#beginMutation();
    try {
      this.#checkWritable(path);
      const { fullPath, relPath } = this.#resolvePath(path, true);
      let openFlags = fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_EXCL;
      if (!this.#windows) openFlags |= fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;
      const fileMode = typeof mode === 'number' ? (mode & 0o777) : 0o644;
      const fd = fs.openSync(fullPath, openFlags, fileMode);
      try {
        const stats = this.#checkRegular(fs.fstatSync(fd, { bigint: true }));
        if (!stats.isFile()) throw fsErr('EISDIR', 'Expected regular file');
        return this.#wrapFile(fd, relPath, true);
      } catch (err) {
        fs.closeSync(fd);
        throw err;
      }
    } finally {
      this.#endMutation();
    }
  }

  mkdir(path: string, mode: number): void {
    this.#checkRoot();
    this.#beginMutation();
    try {
      this.#checkWritable(path);
      const { fullPath } = this.#resolvePath(path, true);
      const dirMode = typeof mode === 'number' ? (mode & 0o777) : 0o755;
      fs.mkdirSync(fullPath, dirMode);
    } finally {
      this.#endMutation();
    }
  }

  symlink(): void {
    throw fsErr('EPERM', 'Symlink creation is not supported on guarded host mounts');
  }

  link(): void {
    throw fsErr('EPERM', 'Hard link creation is not supported on guarded host mounts');
  }

  remove(path: string, dir: boolean): void {
    this.#checkRoot();
    this.#beginMutation();
    try {
      this.#checkWritable(path, true);
      const { fullPath } = this.#resolvePath(path);
      if (fullPath === this.#root) throw fsErr('EPERM', 'Cannot remove mount root');
      if (dir) fs.rmdirSync(fullPath);
      else fs.unlinkSync(fullPath);
    } finally {
      this.#endMutation();
    }
  }

  rename(from: string, to: string): void {
    this.#checkRoot();
    this.#beginMutation();
    try {
      this.#checkWritable(from, true);
      this.#checkWritable(to, true);
      const src = this.#resolvePath(from);
      const dst = this.#resolvePath(to, true);
      if (src.fullPath === this.#root || dst.fullPath === this.#root) {
        throw fsErr('EPERM', 'Cannot rename mount root');
      }
      fs.renameSync(src.fullPath, dst.fullPath);
      for (const h of this.#handles) {
        if (h.relPath === src.relPath || h.relPath.startsWith(src.relPath + '/')) {
          h.relPath = dst.relPath + h.relPath.slice(src.relPath.length);
        }
      }
    } finally {
      this.#endMutation();
    }
  }

  setattr(path: string, attr: FsSetAttr): void {
    this.#checkRoot();
    this.#beginMutation();
    try {
      this.#checkWritable(path);
      const { fullPath } = this.#resolvePath(path);
      if (attr.size !== undefined) fs.truncateSync(fullPath, attr.size);
      if (attr.mode !== undefined && !this.#windows) fs.chmodSync(fullPath, attr.mode & 0o777);
      if (attr.atimeMs !== undefined || attr.mtimeMs !== undefined) {
        const cur = fs.lstatSync(fullPath, { bigint: true });
        fs.utimesSync(
          fullPath,
          (attr.atimeMs ?? Number(cur.atimeMs)) / 1000,
          (attr.mtimeMs ?? Number(cur.mtimeMs)) / 1000,
        );
      }
    } finally {
      this.#endMutation();
    }
  }

  statfs(): FsStatFs {
    return { blocks: 1_000_000, bfree: 500_000, bavail: 500_000, files: 1_000_000, ffree: 500_000, bsize: 4096 };
  }

  close(): void {
    this.#closed = true;
    this.#acceptingWrites = false;
    for (const h of [...this.#handles]) {
      if (!h.closed) {
        h.closed = true;
        try { fs.closeSync(h.fd); } catch { /* ignore */ }
      }
    }
    this.#handles.clear();
    for (const resolve of this.#drainResolvers.splice(0)) resolve();
  }
}
