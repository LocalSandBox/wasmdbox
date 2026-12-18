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
  /** Static machine-scoped secrets (prefer per-exec/grantCredentials leases on resident machines). */
  secrets?: Readonly<Record<string, SecretRuleConfig>>;
  /** Host-side DNS overrides (hostname -> IPv4/IPv6 addresses). */
  dns?: Readonly<Record<string, readonly string[]>>;
  /** Allow loopback, link-local, and RFC1918/private IP destinations. Default: false. */
  allowPrivate?: boolean;
  /** Additional trusted upstream/guest PEM CA certificates. */
  caCerts?: readonly string[];
}

export interface HostRootMount {
  hostPath: string;
  readOnly?: boolean;
  /** Mount-relative subtrees that remain readable but cannot be mutated. */
  denyWritePaths?: readonly string[];
}

export interface ReadonlyDiskMount {
  path: string;
  sha256?: string;
  /** Informational guest mount point (e.g. '/opt/wasmdbox', auto-mounted by label 'wasmdboxtools' or 'pack:<name>'). */
  guestPath?: string;
}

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

export interface BundledDistroInfo {
  readonly distroPath: string;
  readonly sha256: string;
  readonly size: number;
  readonly abiVersion: string;
}

export interface MachineImageOptions {
  /**
   * Path to the Debian 13 arm64 EROFS base distro image (`base-debian.erofs`).
   * Because published npm tarballs exclude `.erofs` binaries, external consumers should stage
   * `base-debian.erofs` from GitHub Releases and pass its local path here.
   */
  distroPath?: string;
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
  image?: MachineImageOptions;
  dataDisk?: MachineDataDiskOptions;
  readonlyDisks?: readonly ReadonlyDiskMount[];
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
   * Per-execution virtual root mounts (e.g. `{ '/workspace': { hostPath, readOnly: false, denyWritePaths: ['.protected'] } }`).
   * Omitted virtual paths do not exist in the pivoted root (`ENOENT`).
   */
  roots?: Readonly<Record<string, HostRootMount>>;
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
  /** Maximum captured/delivered bytes per stream. Default: 512 KiB. Set `null` for unbounded output. */
  outputBytes?: number | null;
  /** Throw `CommandError` on nonzero exit. Default: false. */
  check?: boolean;
}

export interface ExecOptions extends CommandOptions {
  stdin?: string | Uint8Array;
}

export interface SpawnOptions extends CommandOptions {
  stdin?: 'pipe' | 'closed';
  /**
   * When true, stdout delivers raw unbounded binary chunks without UTF-8 capture or `outputBytes` truncation
   * (intended for framed binary RPC channels over stdio).
   */
  rawBinaryStdout?: boolean;
}

export interface CommandResult {
  hostEntriesOmitted?: number;
  exitCode: number;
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
  wait(): Promise<CommandResult>;
  kill(): Promise<void>;
}

export type MachineState = 'booting' | 'ready' | 'draining' | 'closed' | 'failed';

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
