import type { Duplex, Readable, Writable } from 'node:stream';

export interface SecretRuleConfig {
  value: string;
  hosts: readonly string[];
  ports?: readonly number[];
}

export interface NetworkOptions {
  /** Destination-port allowlist. Omitted permits any port; [] denies every port. */
  ports?: readonly number[];
  allow?: readonly string[];
  deny?: readonly string[];
  /** Host-side DNS overrides (hostname -> IPv4/IPv6 addresses). */
  dns?: Readonly<Record<string, readonly string[]>>;
  /** Allow loopback, link-local, and RFC1918/private IP destinations. Default: false. */
  allowPrivate?: boolean;
  /** Additional trusted upstream/guest PEM CA certificates. */
  caCerts?: readonly string[];
}

export interface HostRootMount {
  type: 'host';
  hostPath: string;
  /** Host mounts are read-only unless explicitly writable. */
  writable?: boolean;
  /** Mount-relative subtrees that remain readable but cannot be mutated. */
  denyWritePaths?: readonly string[];
}

export interface MemoryRootMount {
  type: 'memory';
  /**
   * Read-only in-memory files with single-component names (e.g. `{ 'guest.cjs': bytes }`).
   * Staged into the VM's already-mounted read-only `MemoryFs` with zero host temp dirs and zero 9p hot-mounts.
   */
  files: Readonly<Record<string, Uint8Array | string>>;
}

export type RootMount = HostRootMount | MemoryRootMount;

export interface ToolPackMount {
  /** Pack identifier (alphanumeric, '.', '-', '_'). */
  name: string;
  /** Local host path to a read-only EROFS pack image. */
  path: string;
  /** Optional SHA-256 hex digest verified before mounting. */
  sha256?: string;
  /**
   * Optional shared read-only target directory under `/opt/` (e.g. `'/opt/wasmdbox'`) into which
   * multiple independent `.erofs` packs are logically merged via Linux `overlayfs` (zero recompression).
   * When omitted, the pack mounts at `/opt/packs/<name>` and links `bin/*` into `/opt/packs/bin`.
   */
  overlayTarget?: string;
}

export interface MachineImageOptions {
  /**
   * Path to the Debian 13 arm64 EROFS base distro image (`base-debian.erofs`).
   * Because published npm tarballs exclude `.erofs` binaries, external consumers should stage
   * `base-debian.erofs` from GitHub Releases and pass its local path here.
   */
  distroPath: string;
  /** Optional SHA-256 hex digest to verify before booting. */
  sha256?: string;
  /** Optional override for unkernel.wasm path. */
  kernelPath?: string;
}

export interface MachineDataDiskOptions {
  /** Path to the persistent ext4 kwdata image file (created from 32 GiB sparse template if absent). */
  path: string;
  /** Optional custom KWSPARS1 gzipped template path (defaults to bundled assets/distro/kwdata-32g.kwsparse.gz). */
  templatePath?: string;
}

export interface MachineResourceOptions {
  /** Guest RAM in MiB. Default: 4096 on >=30 GiB hosts, otherwise 2048. */
  memoryMiB?: number;
  /** Number of SMP vCPUs (inline SMP). Default: min(4, max(2, floor(hostCpus/2))). */
  cpus?: number;
  /** Enable compressed in-RAM swap (/dev/zram0). Default: true. */
  zram?: boolean;
}

export interface MachineOptions {
  image: MachineImageOptions;
  dataDisk?: MachineDataDiskOptions;
  /**
   * Independent read-only EROFS tool packs mounted via loop devices at `/opt/packs/<name>`
   * (or merged into `overlayTarget` via read-only Linux `overlayfs`). Not bounded by the 16-disk
   * `kwblk` limit, and additional packs can be hot-mounted at runtime via `mountPack()`.
   */
  packs?: readonly ToolPackMount[];
  network?: false | NetworkOptions;
  resources?: MachineResourceOptions;
  /**
   * Default environment variables applied to every non-privileged execution unless overridden.
   * When managed networking (`network !== false`) is active, entries in `RESERVED_TLS_ENV_NAMES`
   * are stripped and replaced by the managed guest CA bundle paths.
   */
  env?: Readonly<Record<string, string>>;
  startupTimeoutMs?: number;
  signal?: AbortSignal;
  /** Optional diagnostic logger for host/kernel messages. */
  log?: (line: string) => void;
}

export interface CredentialLease {
  readonly leaseId: string;
  /** Map of env var name -> 128-byte placeholder token. */
  readonly env: Readonly<Record<string, string>>;
  readonly revoked: boolean;
  revoke(): void;
}

export interface CommandOptions {
  cwd?: string;
  /**
   * Per-command environment variables. When managed networking (`network !== false`) is active,
   * entries in `RESERVED_TLS_ENV_NAMES` are stripped and replaced by the managed guest CA bundle paths.
   */
  env?: Readonly<Record<string, string>>;
  /**
   * Per-execution virtual root mounts: either host directories (`{ type: 'host', hostPath, writable?, denyWritePaths? }`)
   * or read-only in-memory files (`{ type: 'memory', files: { 'input.pdf': bytes } }`).
   * Omitted virtual paths do not exist in the pivoted root (`ENOENT`).
   */
  roots?: Readonly<Record<string, RootMount>>;
  /**
   * Ephemeral exec-scoped secrets: minted before launch and revoked immediately once the command exits
   * and its cgroup process tree terminates.
   */
  secrets?: Readonly<Record<string, SecretRuleConfig>>;
  /** Additional pre-granted session/service credential leases. */
  credentialLeases?: readonly CredentialLease[];
  /**
   * Isolate both IP networking AND host `AF_VSOCK` (2-step netns with `child_ns_mode=local`).
   * Useful for zero-network sandboxed code runners.
   */
  isolateNetwork?: boolean;
  /**
   * Mount a fresh empty tmpfs at `/home/user` instead of exposing persistent `/home/user`.
   * Useful when isolated scripts must not read user caches or CLI configs.
   */
  isolateHome?: boolean;
  /** Run as root inside the pivoted mount namespace (for explicit apt maintenance). Default: false (uid 1000). */
  privileged?: boolean;
  /** Share VM `/tmp` instead of mounting a private per-command tmpfs `/tmp`. Default: false. */
  shareTmp?: boolean;
  /** Per-command cgroup v2 `memory.max` cap in bytes. */
  memoryMaxBytes?: number;
  /** Per-command cgroup v2 `pids.max` cap. */
  pidsMax?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface ExecOptions extends CommandOptions {
  stdin?: string | Uint8Array;
  /** Maximum captured bytes per stream. Default: 512 KiB. Set `null` for unbounded output. */
  outputBytes?: number | null;
  /** Throw `CommandError` on nonzero exit. Default: false. */
  check?: boolean;
}

export interface SpawnOptions extends CommandOptions {
  stdin?: 'pipe' | 'closed';
}

export interface SpawnResult {
  hostEntriesOmitted?: number;
  exitCode: number;
}

export interface CommandResult extends SpawnResult {
  stdout: string;
  stderr: string;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
}

export interface MachineProcess {
  readonly runId: string;
  readonly stdout: Readable;
  readonly stderr: Readable;
  readonly stdin: Writable | null;
  wait(): Promise<SpawnResult>;
  kill(): Promise<void>;
}

export type MachineState = 'ready' | 'draining' | 'closed' | 'failed';

export interface MachineStats {
  state: MachineState;
  memoryMiB: number;
  cpus: number;
  activeRuns: number;
  mountedRoots: number;
  mountedPacks: number;
  uptimeMs: number;
  hostRssBytes: number;
  dataDiskBytes?: number;
}

export interface GuestConnection {
  stream: Duplex;
  close(): void;
}
