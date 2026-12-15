# Host Directory Mounts and Private Runtime Storage

## Requirement

Provide direct host-directory mounts across macOS, Linux, and Windows without native addons (`2026-09-29` `ac7210a`), protected writable workfolders (`2026-10-12` `1e6de02`), persistent host-backed `/workspace` storage with private runtime CA storage (`2026-10-14` `a442bf0`), and explicit cross-OS regression gates (`2026-10-15` `7d49ca8`, `6827fde`).

## Decision

### 1. Mount Bridge Architecture & Storage Semantics

- **Dual sync bridge**: [`src/internal/host-filesystem.ts`](../src/internal/host-filesystem.ts#L1-L84) provides both `installHostFileSystemWorkerBridge` (nested guest worker `SharedArrayBuffer` + `Atomics.wait` synchronous RPC, 30 s timeout) and `installHostFileSystemClientBridge` (direct synchronous dispatch in the supervisor for SDK initialization and host-backed `cwd` validation, restored in `0.3.0`). Both preserve errno codes and redact native host paths from errors.
- **Buffer retry safety**: [`host-filesystem.ts:55-78`](../src/internal/host-filesystem.ts#L55-L78) starts with a 512 KiB response buffer and retries only oversized `readDir` responses (`ENOBUFS`) up to 32 MiB; mutating RPCs never retry and return `EOVERFLOW` above 32 MiB.
- **Exact `/workspace` host storage**: Mounting an existing host directory at exact `guestPath: '/workspace'` selects `builder.storageHost(id)` instead of `mountHost`, making the default working directory persistent. Descendants of `/workspace`, overlapping mounts, `/.wasmdbox`, `/tmp`, `/dev`, runtime directories, and `/` are rejected ([`src/internal/node-host-filesystem.ts`](../src/internal/node-host-filesystem.ts)).
- **Non-transactional `files` import & no `sandbox.fs`**: With a `/workspace` host mount, `options.files` writes directly into that host directory during `Sandbox.create()`, overwriting matching files and obeying `readOnly` and `denyWritePaths`. Creation is not transactional (failure, timeout, or cancellation can leave partial writes; no rollback or retry). Closing a sandbox releases handles and never deletes mounted user files. Commands can use a host mount or its subdirectory directly as `cwd`.

### 2. Write Protection, Entry Omission & Private CA Mount

- **`denyWritePaths`**: Mount-relative subtrees (e.g., `denyWritePaths: ['.protected']`) stay readable while blocking all write APIs, writable handles, and ancestor renames/moves; comparisons are case-insensitive on macOS and Windows.
- **Symlink/hardlink/special-file handling**: Direct access to host symlinks, multi-hardlink regular files, and special files is rejected (`EPERM`/error). Directory enumeration skips them and increments a sandbox-lifetime counter exposed as optional `CommandResult.hostEntriesOmitted` ([`src/types.ts:56-58`](../src/types.ts#L56-L58), [`src/internal/sandbox-worker.ts:171`](../src/internal/sandbox-worker.ts#L171)); repeated scans count again.
- **Private `/.wasmdbox` runtime mount**: When `network.secrets` or `network.caCerts` is configured, [`Sandbox.create()`](../src/sandbox.ts#L74-L79) allocates a parent-owned temp dir (`wasmdbox-runtime-*`), and the worker writes `ca.pem` (`0600`) and attaches it via the Symbol-gated [`internalRuntimeMount()`](../src/internal/node-host-filesystem.ts#L6-L12) at read-only `/.wasmdbox` (`NODE_EXTRA_CA_CERTS=/.wasmdbox/ca.pem`). Public mount options cannot mint this capability, and SDK files are never written into `/workspace` (even if the user has `.wasmdbox` files). An imported `NODE_EXTRA_CA_CERTS` file is merged into the managed bundle when enabled ([`src/internal/sandbox-worker.ts:73-86`](../src/internal/sandbox-worker.ts#L73-L86)). The parent deletes the temp dir after worker termination on close or SDK-managed failure; hard-killing the host process leaves no background sweeper.

### 3. Windows Path Semantics and Platform Regression Gates

- **Windows path policy** ([`hostRelativePathParts()`](../src/internal/node-host-filesystem.ts#L71-L80)): Guests always use POSIX paths (e.g., `/mounted/report.txt`). On Windows, components containing control/reserved characters (`<>:"|?*`), trailing dots/spaces, NTFS ADS (`file:stream`), or DOS device names (`CON`, `PRN`, `AUX`, `NUL`, `COM1`–`COM9`, `LPT1`–`LPT9`) fail with `EPERM` without creating/overwriting files. UNC/SMB shares and mapped network drives are outside the tested contract.
- **Regression gates** ([`tests/workspace-mount.test.mjs`](../tests/workspace-mount.test.mjs), [`tests/windows-host-filesystem.test.mjs`](../tests/windows-host-filesystem.test.mjs), [`tests/host-mount.test.mjs`](../tests/host-mount.test.mjs)): Case sensitivity is probed dynamically on the temporary volume rather than inferred from OS. Each gate verifies persisted host bytes and executes a subsequent command in the same sandbox:
  - *Case-only rename (`mv readme.md README.md`)*: Uses native `rename` (not copy/delete); data survives with exact new spelling.
  - *Case aliases (`Foo` and `foo` on case-insensitive volume)*: One host file holds the last write. Wasmer may list both spellings within the creating command; the next command must list the single host entry and read latest contents via both names.
  - *Windows exclusive file lock*: Guest delete must fail with a busy/permission error or WASIX's exact `I/O error` diagnostic, preserve contents, and keep the sandbox usable once released.
  - *Windows >260-char nested paths*: Must persist at full path or explicitly report `ENAMETOOLONG` (never silently shortened/aliased).
  - *macOS NFD/NFC (`café.txt`)*: NFC lookup of host NFD file works on default APFS; other volumes may return `ENOENT` while preserving original spelling and contents.
  - *POSIX executable bits*: Default shell has no `chmod` (exit 127), and guest `fs.chmodSync()` may return success while host mode remains `0644` (host permission changes are unsupported; set/verify permissions on the host).

### Trade-offs (Why A over B)

- **Pure Node `fs` adapter over `SharedArrayBuffer` RPC vs. native N-API addon**: Eliminates a cross-OS native build matrix and supports Windows out of the box, at the cost of blocking the sandbox supervisor during synchronous I/O and lacking native `openat`/OS-level race immunity against concurrent external host directory swaps.
- **Private temp dir at `/.wasmdbox` vs. writing CA files into `/workspace`**: Prevents SDK files from polluting or colliding with persistent host-backed user workspaces.

### `[Workaround]` Windows Handle & Symlink Constraints

- **`[Workaround]` Pre/post-open file-identity check on Windows**: Because Windows lacks `O_NOFOLLOW`, [`node-host-filesystem.ts`](../src/internal/node-host-filesystem.ts) canonicalizes components, opens without truncating, and verifies file identity before/after opening (using exclusive create for new files, so concurrent creators can see `EEXIST`). Not atomic against adversarial concurrent host directory replacement.
- **Windows append-handle truncation**: Append writes use native append handles; truncating through an append handle can fail on Windows, so callers must open a regular writable handle to resize. EdgeJS also omits some Node `fs` APIs (e.g., `fs.utimesSync()` may return `ENOSYS`).
