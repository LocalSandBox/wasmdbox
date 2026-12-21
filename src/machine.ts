import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import { resolve } from 'node:path';
import { Duplex, Readable, type Writable } from 'node:stream';
import {
  checkSupport,
  createKernel,
  MemoryFs,
  type BlockDevice,
  type KernelHandle,
  type Subprocess,
} from 'unkernel/node';
import { CommandError, MachineError } from './errors.js';
import { RESERVED_TLS_ENV_NAMES } from './internal/credential-leases.js';
import { openPreparedDataDisk, type DiskLock } from './internal/disk-lock.js';
import { verifyFileSha256 } from './internal/distro-assets.js';
import { stageMemoryRoot } from './internal/memory-roots.js';
import { createManagedNetBackend, type ManagedNetBackend } from './internal/net-backend.js';
import { defaultCpus, defaultMemoryMiB, validateEnv, validateSpawnArguments } from './internal/options.js';
import { PackMountManager } from './internal/pack-mounts.js';
import { captureStream, createStdinBridge, DEFAULT_OUTPUT_BYTES, prepareLargeArgvJob, pumpStream } from './internal/process-io.js';
import {
  RootMountManager,
  validateGuestVirtualRootSet,
  type ManagedRootEntry,
} from './internal/root-mounts.js';
import type {
  CommandOptions,
  CommandResult,
  CredentialLease,
  ExecOptions,
  GuestConnection,
  MachineOptions,
  MachineProcess,
  MachineState,
  MachineStats,
  SecretRuleConfig,
  SpawnOptions,
  SpawnResult,
  ToolPackMount,
} from './types.js';

export const DEFAULT_PATH = '/opt/wasmdbox/bin:/opt/packs/bin:/home/user/.local/bin:/usr/local/bin:/usr/bin:/bin';

const PRIVILEGED_PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';
const DEFAULT_STARTUP_TIMEOUT_MS = 120_000;
const CGROUP_CLEANUP_TIMEOUT_MS = 5_000;

type CancellationKind = 'TIMEOUT' | 'ABORTED' | 'KILLED';

interface RootBinding {
  readonly entry: ManagedRootEntry;
  readonly omittedBefore: number;
}

function buildEnterArgs(
  runId: string,
  cwd: string,
  options: CommandOptions,
  bindSpecs: readonly string[],
  effectiveArgv: readonly string[],
  jobFileName?: string,
): string[] {
  const args: string[] = ['--run-id', runId, '--cwd', cwd];
  if (options.isolateNetwork) args.push('--isolate-net');
  if (options.isolateHome) args.push('--isolate-home');
  if (options.privileged) args.push('--privileged');
  if (options.shareTmp) args.push('--share-tmp');
  if (options.memoryMaxBytes !== undefined) args.push('--memory-max', String(options.memoryMaxBytes));
  if (options.pidsMax !== undefined) args.push('--pids-max', String(options.pidsMax));
  if (jobFileName) args.push('--script-file', `/run/wasmdbox/jobs${jobFileName}`);
  for (const spec of bindSpecs) {
    args.push('--bind', spec);
  }
  args.push('--', ...effectiveArgv);
  return args;
}

function buildGuestEnv(
  baseEnv: Readonly<Record<string, string>>,
  net: ManagedNetBackend | undefined,
  options: CommandOptions,
  execLease?: CredentialLease,
): Record<string, string> {
  const env: Record<string, string> = {
    PATH: options.privileged ? PRIVILEGED_PATH : DEFAULT_PATH,
    HOME: options.privileged ? '/root' : '/home/user',
    USER: options.privileged ? 'root' : 'user',
    LOGNAME: options.privileged ? 'root' : 'user',
    LANG: 'C.UTF-8',
    ...(options.privileged ? {} : baseEnv),
    ...(options.env ?? {}),
  };
  for (const lease of options.credentialLeases ?? []) {
    Object.assign(env, lease.env);
  }
  if (execLease) {
    Object.assign(env, execLease.env);
  }
  if (net) {
    for (const key of RESERVED_TLS_ENV_NAMES) {
      delete env[key];
    }
    Object.assign(env, net.guestEnv);
  }
  return env;
}

function wrapOptionTypeError<T>(fn: () => T): T {
  try {
    return fn();
  } catch (err) {
    if (err instanceof MachineError) throw err;
    if (err instanceof TypeError) {
      throw new MachineError('INVALID_OPTIONS', err.message, { cause: err });
    }
    throw err;
  }
}

/**
 * A resident Linux virtual machine powered by pithings/unkernel (inline SMP).
 * Supports per-execution pivot_root mount namespaces, generation-gated 9p host mounts,
 * loop + overlayfs EROFS tool packs, cgroup v2 process-tree isolation, and dynamic L4/MITM credential leases.
 */
export class LinuxMachine {
  readonly #vm: KernelHandle;
  readonly #net: ManagedNetBackend | undefined;
  readonly #jobsFs: MemoryFs;
  readonly #disks: BlockDevice[];
  readonly #diskLock: DiskLock | undefined;
  readonly #dataDiskPath: string | undefined;
  readonly #baseEnv: Readonly<Record<string, string>>;
  readonly #memoryMiB: number;
  readonly #cpus: number;
  readonly #startedAt: number;
  readonly #roots: RootMountManager;
  readonly #packs: PackMountManager;

  #state: MachineState = 'ready';
  #failure?: MachineError;
  #closePromise?: Promise<void>;
  readonly #activeRuns = new Map<string, { cancel: (kind: CancellationKind) => void; done: Promise<void> }>();

  private constructor(init: {
    vm: KernelHandle;
    net: ManagedNetBackend | undefined;
    jobsFs: MemoryFs;
    disks: BlockDevice[];
    diskLock: DiskLock | undefined;
    dataDiskPath: string | undefined;
    baseEnv: Readonly<Record<string, string>>;
    memoryMiB: number;
    cpus: number;
  }) {
    this.#vm = init.vm;
    this.#net = init.net;
    this.#jobsFs = init.jobsFs;
    this.#disks = init.disks;
    this.#diskLock = init.diskLock;
    this.#dataDiskPath = init.dataDiskPath;
    this.#baseEnv = init.baseEnv;
    this.#memoryMiB = init.memoryMiB;
    this.#cpus = init.cpus;
    this.#startedAt = Date.now();
    this.#roots = new RootMountManager(init.vm);
    this.#packs = new PackMountManager(init.vm, () => this.#assertReady());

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

  static async boot(options: MachineOptions): Promise<LinuxMachine> {
    if (!options?.image?.distroPath || typeof options.image.distroPath !== 'string') {
      throw new MachineError('INVALID_OPTIONS', 'image.distroPath is required');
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

    const distroPath = resolve(options.image.distroPath);
    const distroSha256 = options.image.sha256;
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
    let dataDiskPath: string | undefined;
    const disks: BlockDevice[] = [];
    let netBackend: ManagedNetBackend | undefined;
    let vm: KernelHandle | undefined;
    let machine: LinuxMachine;

    try {
      if (options.dataDisk?.path) {
        const prepared = await openPreparedDataDisk(options.dataDisk);
        dataDiskPath = prepared.dataDiskPath;
        diskLock = prepared.diskLock;
        disks.push(prepared.disk);
      }

      const caFs = new MemoryFs();
      const jobsFs = new MemoryFs();

      if (options.network !== false) {
        try {
          netBackend = await createManagedNetBackend(options.network ?? {}, fatalErr => {
            log(`[wasmdbox:net] fatal: ${fatalErr.message}`);
          });
        } catch (err) {
          if (err instanceof TypeError) {
            throw new MachineError('INVALID_OPTIONS', err.message, { cause: err });
          }
          throw err;
        }
        for (const [fileName, pem] of Object.entries(netBackend.caFiles)) {
          caFs.writeFile(fileName, pem, { mode: 0o444 });
        }
      }

      const abortController = new AbortController();
      const onParentAbort = () => abortController.abort();
      options.signal?.addEventListener('abort', onParentAbort, { once: true });
      const timer = setTimeout(() => abortController.abort(), startupTimeoutMs);

      try {
        vm = await createKernel({
          distro: distroPath,
          ...(options.image.kernelPath ? { kernel: resolve(options.image.kernelPath) } : {}),
          ...(disks.length ? { disks } : {}),
          ...(netBackend ? { net: netBackend.backend } : {}),
          mounts: {
            ...(netBackend ? { [netBackend.caMountDir]: { fs: caFs, readOnly: true } } : {}),
            '/run/wasmdbox/jobs': { fs: jobsFs, readOnly: true },
          },
          memoryMiB,
          cpus,
          zram,
          worker: false,
          signal: abortController.signal,
          log,
        });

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
          throw new MachineError('STARTUP_TIMEOUT', `Machine startup timed out after ${startupTimeoutMs}ms`, {
            cause: err,
          });
        }
        if (err instanceof MachineError) throw err;
        throw new MachineError('BOOT_FAILED', `Failed to boot unkernel Linux machine: ${(err as Error).message}`, {
          cause: err,
        });
      } finally {
        clearTimeout(timer);
        options.signal?.removeEventListener('abort', onParentAbort);
      }

      machine = new LinuxMachine({
        vm,
        net: netBackend,
        jobsFs,
        disks,
        diskLock,
        dataDiskPath,
        baseEnv: Object.freeze({ ...(options.env ?? {}) }),
        memoryMiB: vm.memoryMiB,
        cpus: vm.stats().cpus,
      });
    } catch (error) {
      if (vm) await vm.stop().catch(() => {});
      if (netBackend) await netBackend.close().catch(() => {});
      for (const disk of disks) {
        try { (disk as BlockDevice & { close?(): void }).close?.(); } catch { /* ignore */ }
      }
      diskLock?.release();
      throw error;
    }

    if (options.packs?.length) {
      try {
        await machine.#packs.mountInitialPacks(options.packs);
      } catch (err) {
        await machine.close().catch(() => {});
        throw err;
      }
    }

    return machine;
  }

  /**
   * Notify the machine that host tools mutated files under hostPath.
   * The next command referencing hostPath mounts a fresh 9p superblock, bypassing 1s v9fs metadata caching.
   */
  bumpRootGeneration(hostPath: string): number {
    return this.#roots.bumpGeneration(hostPath);
  }

  /**
   * Hot-mount an independent read-only EROFS tool pack via loop device without rebooting.
   * Supports standalone `/opt/packs/<name>` mounts and `overlayTarget` logical `overlayfs` merging.
   */
  async mountPack(pack: ToolPackMount): Promise<void> {
    await this.#packs.mountPack(pack);
  }

  /** Unmount a previously loop-mounted tool pack and refresh its overlayTarget or `/opt/packs/bin` symlinks. */
  async unmountPack(name: string): Promise<void> {
    await this.#packs.unmountPack(name);
  }

  mountedPacks(): readonly string[] {
    return this.#packs.mountedNames();
  }

  grantCredentials(
    secrets: Readonly<Record<string, SecretRuleConfig>>,
    options?: { ttlMs?: number },
  ): CredentialLease {
    this.#assertReady();
    if (!this.#net) {
      throw new MachineError('INVALID_OPTIONS', 'Cannot grant credentials when networking is disabled');
    }
    return wrapOptionTypeError(() => this.#net!.grantCredentials(secrets, options));
  }

  async exec(argv: readonly string[], options: ExecOptions = {}): Promise<CommandResult> {
    const { stdin, outputBytes = DEFAULT_OUTPUT_BYTES, check, ...rest } = options;
    if (stdin !== undefined && typeof stdin !== 'string' && !(stdin instanceof Uint8Array)) {
      throw new MachineError('INVALID_OPTIONS', 'stdin must be string or Uint8Array');
    }
    if (outputBytes !== null && (!Number.isSafeInteger(outputBytes) || outputBytes < 0)) {
      throw new MachineError('INVALID_OPTIONS', 'outputBytes must be a non-negative safe integer or null');
    }
    const started = await this.#start(argv, { ...rest, stdin: stdin === undefined ? 'closed' : 'pipe' });
    const captures = Promise.all([
      captureStream(started.stdout, outputBytes),
      captureStream(started.stderr, outputBytes),
    ]);
    if (stdin !== undefined) started.stdin!.end(stdin);
    const [{ errorCode, ...status }, [out, err]] = await Promise.all([started.outcome, captures]);
    const result: CommandResult = {
      ...status,
      stdout: out.text,
      stderr: err.text,
      stdoutTruncated: out.truncated,
      stderrTruncated: err.truncated,
    };
    if (errorCode) throw new CommandError(errorCode, result);
    if (check && result.exitCode !== 0) throw new CommandError('NON_ZERO_EXIT', result);
    return result;
  }

  async spawn(argv: readonly string[], options: SpawnOptions = {}): Promise<MachineProcess> {
    const started = await this.#start(argv, options);
    const finishedPromise = started.outcome.then(({ errorCode, ...status }) => {
      if (errorCode) throw new CommandError(errorCode);
      return status;
    });
    return Object.freeze({
      runId: started.runId,
      stdout: started.stdout,
      stderr: started.stderr,
      stdin: started.stdin,
      wait: () => finishedPromise,
      kill: async () => {
        started.triggerKill();
        try {
          await finishedPromise;
        } catch (err) {
          if (err instanceof CommandError && err.code !== 'TERMINATION_FAILED') return;
          throw err;
        }
      },
    });
  }

  async #start(argv: readonly string[], options: SpawnOptions = {}): Promise<{
    runId: string;
    stdout: Readable;
    stderr: Readable;
    stdin: Writable | null;
    triggerKill: () => void;
    outcome: Promise<SpawnResult & { errorCode?: CommandError['code'] }>;
  }> {
    this.#assertReady();
    validateSpawnArguments(argv, options);
    if (options.signal?.aborted) {
      throw new CommandError('ABORTED');
    }

    if (
      options.roots !== undefined &&
      (typeof options.roots !== 'object' || options.roots === null || Array.isArray(options.roots))
    ) {
      throw new MachineError('INVALID_OPTIONS', 'roots must be an object');
    }
    const requestedRoots = options.roots ?? {};
    validateGuestVirtualRootSet(Object.keys(requestedRoots));

    const cwd = options.cwd ?? '/home/user';
    if (!cwd.startsWith('/') || cwd.includes('\0')) {
      throw new MachineError('INVALID_OPTIONS', `Invalid cwd: ${cwd}`);
    }

    const runId = randomBytes(12).toString('hex');
    let cancelKind: CancellationKind | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let activeSub: Subprocess | undefined;
    let resolvePendingDone: (() => void) | undefined;
    const pendingDone = new Promise<void>(resolveDone => { resolvePendingDone = resolveDone; });

    const killActiveSub = () => {
      if (!activeSub) return;
      try { activeSub.kill('SIGTERM'); } catch { /* ignore */ }
      void this.#runCleanup(runId, CGROUP_CLEANUP_TIMEOUT_MS).catch(() => {});
    };

    const triggerCancel = (kind: CancellationKind) => {
      if (cancelKind) return;
      cancelKind = kind;
      if (timer) clearTimeout(timer);
      killActiveSub();
    };

    const onAbort = () => triggerCancel('ABORTED');
    options.signal?.addEventListener('abort', onAbort, { once: true });
    if (options.timeoutMs !== undefined) {
      timer = setTimeout(() => triggerCancel('TIMEOUT'), options.timeoutMs);
    }
    this.#activeRuns.set(runId, { cancel: triggerCancel, done: pendingDone });

    const rootBindings: RootBinding[] = [];
    const bindSpecs: string[] = [];
    let execLease: CredentialLease | undefined;
    let jobFileName: string | undefined;
    let memRunDir: string | undefined;
    let released = false;

    const releaseRunResources = () => {
      if (released) return;
      released = true;
      if (timer) clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      execLease?.revoke();
      if (jobFileName) {
        try { this.#jobsFs.rm(jobFileName, { force: true }); } catch { /* ignore */ }
      }
      if (memRunDir) {
        try { this.#jobsFs.rm(memRunDir, { recursive: true, force: true }); } catch { /* ignore */ }
      }
      for (const b of rootBindings) this.#roots.release(b.entry);
      this.#activeRuns.delete(runId);
      resolvePendingDone?.();
    };

    const throwIfCancelledOrClosed = () => {
      if (cancelKind) throw new CommandError(cancelKind);
      this.#assertReady();
    };

    let sub: Subprocess;
    try {
      let memIdx = 0;
      for (const [virtualPath, config] of Object.entries(requestedRoots)) {
        if (!config || typeof config !== 'object' || Array.isArray(config)) {
          throw new MachineError('INVALID_OPTIONS', `Root ${virtualPath} must be an object`);
        }
        if (config.type === 'host') {
          const entry = await this.#roots.acquire(config);
          rootBindings.push({ entry, omittedBefore: entry.fs.entriesOmitted });
          bindSpecs.push(`${entry.guestMountPath}:${virtualPath}:${entry.readOnly ? 'ro' : 'rw'}`);
        } else if (config.type === 'memory') {
          memRunDir ??= `/mem-${runId}`;
          bindSpecs.push(stageMemoryRoot(this.#jobsFs, `${memRunDir}/${memIdx++}`, virtualPath, config.files));
        } else {
          throw new MachineError('INVALID_OPTIONS', `Root ${virtualPath} must have type "host" or "memory"`);
        }
      }
      throwIfCancelledOrClosed();

      if (options.secrets && Object.keys(options.secrets).length > 0) {
        if (!this.#net) {
          throw new MachineError('INVALID_OPTIONS', 'Cannot attach secrets when networking is disabled');
        }
        execLease = wrapOptionTypeError(() => this.#net!.grantCredentials(options.secrets!));
      }

      const prepared = prepareLargeArgvJob(this.#jobsFs, runId, argv);
      jobFileName = prepared.jobFileName;

      const enterArgs = buildEnterArgs(runId, cwd, options, bindSpecs, prepared.effectiveArgv, jobFileName);
      const guestEnv = buildGuestEnv(this.#baseEnv, this.#net, options, execLease);

      throwIfCancelledOrClosed();
      sub = await this.#vm.spawn('/usr/libexec/wasmdbox-enter', enterArgs, {
        user: 'root',
        cwd: '/',
        env: guestEnv,
        pty: false,
      });
      activeSub = sub;
      if (cancelKind) killActiveSub();
    } catch (err) {
      releaseRunResources();
      if (err instanceof CommandError || err instanceof MachineError) throw err;
      if (err instanceof RangeError) {
        throw new MachineError('INVALID_OPTIONS', err.message, { cause: err });
      }
      throw new MachineError('MACHINE_FAILED', `Failed to spawn guest process: ${(err as Error).message}`, {
        cause: err,
      });
    }

    const stdoutStream = new Readable({ read() {} });
    const stderrStream = new Readable({ read() {} });
    const { stdin: stdinNode, closeStdin } = createStdinBridge(sub.stdin, options.stdin);

    let stdoutBytes = 0;
    let stderrHead = '';
    const stdoutPromise = pumpStream(sub.stdout, stdoutStream, chunk => { stdoutBytes += chunk.length; });
    const stderrPromise = pumpStream(sub.stderr, stderrStream, chunk => {
      if (stderrHead.length < 256) stderrHead += chunk.toString('latin1', 0, 256 - stderrHead.length);
    });

    const outcome = (async (): Promise<SpawnResult & { errorCode?: CommandError['code'] }> => {
      try {
        // Wait for root guest process exit FIRST, then invoke cgroup.kill BEFORE awaiting stdout/stderr EOF
        // so orphaned descendants inheriting stdout/stderr do not hang wait().
        const endState = await sub.ended;
        const endedExitCode = endState.type === 'exit' ? endState.code : -1;

        const cleanupCode = await this.#runCleanup(runId, CGROUP_CLEANUP_TIMEOUT_MS);
        await Promise.all([stdoutPromise, stderrPromise]);

        let hostEntriesOmitted = 0;
        for (const b of rootBindings) {
          hostEntriesOmitted += Math.max(0, b.entry.fs.entriesOmitted - b.omittedBefore);
        }

        const status: SpawnResult = {
          exitCode: endedExitCode,
          ...(hostEntriesOmitted > 0 ? { hostEntriesOmitted } : {}),
        };
        if (cleanupCode !== 0) return { ...status, errorCode: 'TERMINATION_FAILED' };
        if (cancelKind) return { ...status, errorCode: cancelKind };
        if (endedExitCode === 127 && stdoutBytes === 0 && stderrHead.includes('wasmdbox-enter: exec(')) {
          return { ...status, errorCode: 'COMMAND_NOT_FOUND' };
        }
        return status;
      } catch (err) {
        const cleanupCode = await this.#runCleanup(runId, CGROUP_CLEANUP_TIMEOUT_MS);
        if (cleanupCode !== 0) return { exitCode: -1, errorCode: 'TERMINATION_FAILED' };
        throw err;
      } finally {
        await closeStdin();
        stdinNode?.destroy();
        releaseRunResources();
      }
    })();

    return {
      runId,
      stdout: stdoutStream,
      stderr: stderrStream,
      stdin: stdinNode,
      triggerKill: () => triggerCancel('KILLED'),
      outcome,
    };
  }

  /** Connect to a guest TCP port on 127.0.0.1 over vsock. */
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
   * Because `/home/user` is bind-mounted from `/data/home/user`, user files survive intact.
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
        const st = fs.statSync(this.#dataDiskPath);
        dataDiskBytes = typeof st.blocks === 'number' ? st.blocks * 512 : st.size;
      } catch { /* ignore */ }
    }
    return {
      state: this.#state,
      memoryMiB: this.#memoryMiB,
      cpus: this.#cpus,
      activeRuns: this.#activeRuns.size,
      mountedRoots: this.#roots.size,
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
    this.#state = 'draining';

    for (const run of this.#activeRuns.values()) run.cancel('KILLED');
    await Promise.race([
      Promise.allSettled([...this.#activeRuns.values()].map(r => r.done)),
      new Promise(r => setTimeout(r, 3_000)),
    ]);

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

    await this.#roots.closeAll();
    this.#packs.closeAll();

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
