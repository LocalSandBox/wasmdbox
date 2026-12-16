import * as fs from 'node:fs';
import { posix, resolve } from 'node:path';
import type { KernelHandle, Mount } from 'unkernel/node';
import { MachineError } from '../errors.js';
import type { ToolPackMount } from '../types.js';
import { verifyFileSha256 } from './distro-assets.js';
import { canonicalizeHostPath } from './options.js';
import { ReadOnlyFileFs } from './readonly-file-fs.js';

interface ManagedPackEntry {
  readonly canonicalHostPath: string;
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

export function validateOverlayTarget(target: string): string {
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

function samePackSettings(
  entry: ManagedPackEntry | undefined,
  canonicalHostPath: string,
  overlayTarget: string | undefined,
): boolean {
  return entry?.canonicalHostPath === canonicalHostPath && entry.overlayTarget === overlayTarget;
}

/**
 * Manages hot-mounted read-only EROFS tool packs over 9p `ReadOnlyFileFs` + guest loop devices,
 * supporting both standalone `/opt/packs/<name>` mounts and logical `overlayfs` merging across
 * packs sharing an `overlayTarget` (e.g. `'/opt/wasmdbox'`).
 */
export class PackMountManager {
  readonly #vm: KernelHandle;
  readonly #assertReady: () => void;
  readonly #packs = new Map<string, ManagedPackEntry>();
  readonly #pendingPacks = new Map<string, Promise<void>>();

  constructor(vm: KernelHandle, assertReady: () => void) {
    this.#vm = vm;
    this.#assertReady = assertReady;
  }

  get size(): number {
    return this.#packs.size;
  }

  mountedNames(): readonly string[] {
    return [...this.#packs.keys()];
  }

  async mountInitialPacks(packs: readonly ToolPackMount[]): Promise<void> {
    const overlayTargets = new Set<string>();
    for (const pack of packs) {
      if (pack?.overlayTarget !== undefined) {
        const target = await this.#mountPackInternal(pack, false);
        if (target) overlayTargets.add(target);
      } else {
        await this.#mountPackInternal(pack, true);
      }
    }
    for (const target of overlayTargets) {
      if (target) await this.#syncOverlayTarget(target);
    }
  }

  async mountPack(pack: ToolPackMount): Promise<void> {
    await this.#mountPackInternal(pack, true);
  }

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

  closeAll(): void {
    for (const pack of [...this.#packs.values()]) {
      try { pack.fs.close(); } catch { /* ignore */ }
    }
    this.#packs.clear();
  }

  async #mountPackInternal(pack: ToolPackMount, syncOverlay: boolean): Promise<string | undefined> {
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
    const canonical = canonicalizeHostPath(resolvedPath);

    if (this.#packs.has(pack.name)) {
      if (samePackSettings(this.#packs.get(pack.name), canonical, overlayTarget)) return overlayTarget;
      throw new MachineError(
        'INVALID_OPTIONS',
        `Pack "${pack.name}" is already mounted with different settings; call unmountPack() first`,
      );
    }

    const inflight = this.#pendingPacks.get(pack.name);
    if (inflight) {
      await inflight;
      if (samePackSettings(this.#packs.get(pack.name), canonical, overlayTarget)) return overlayTarget;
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
        // Note: /usr/local/bin/node symlink ensures privileged runs (root PATH) also resolve pack-supplied node.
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
          canonicalHostPath: canonical,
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
          await this.#vm
            .exec(
              '/bin/sh',
              ['-c', 'umount "$1" 2>/dev/null || umount -l "$1" 2>/dev/null || true; rmdir "$1" 2>/dev/null || true', 'wasmdbox-pack-rb', guestMountPath],
              { user: 'root', cwd: '/', timeout: 5_000 },
            )
            .catch(() => {});
        }
        if (srcMount) await srcMount.unmount().catch(() => {});
        fileFs.close();
        if (err instanceof MachineError) throw err;
        throw new MachineError('MOUNT_FAILED', `Failed to mount pack "${pack.name}": ${(err as Error).message}`, {
          cause: err,
        });
      }
    })();

    this.#pendingPacks.set(pack.name, work);
    try {
      await work;
      return overlayTarget;
    } finally {
      this.#pendingPacks.delete(pack.name);
    }
  }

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
}
