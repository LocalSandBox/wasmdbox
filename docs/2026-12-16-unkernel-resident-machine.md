# Unkernel Resident LinuxMachine Runtime (wasmdbox v2)

## Requirement

- Replace the ephemeral `@wasmer/sdk` + WEBC/WASIX sandbox runtime with a single resident arm64 Debian 13 Linux virtual machine powered by `pithings/unkernel` (`unkernel@0.3.0-261211-8c60aa6`).
- Preserve all wasmdbox capability-isolation invariants across concurrent runs in one shared VM: per-run virtual root visibility, `.protected` write protection, immediate host-edit visibility, deterministic process-tree cleanup, L4 + MITM credential substitution with live revocation, and zero-network isolation for `local-javascript`.
- Support persistent user tool installs (`apt`, `pip`, `uv`, `npm`, `/home/user`) across chats and restarts on a 32 GiB sparse ext4 `kwdata.img`, with a non-destructive system overlay reset that preserves `/home/user`.
- Keep offline startup self-contained with zero host network fetches.

## Decision

### Single-Paradigm Resident `LinuxMachine` Dropping Legacy `Sandbox.create()` [Interface Change]

- **Problem**: Maintaining both the legacy Wasmer/WEBC ephemeral `Sandbox.create()` API and a new resident Linux VM API would force dual runtimes, dual security models, and WEBC packaging debt inside `wasmdbox`.
- **Decision**: Chose to replace `Sandbox` completely with `LinuxMachine` (`LinuxMachine.boot()`, `exec()`, `spawn()`, `grantCredentials()`, `bumpRootGeneration()`, `connect()`, `fetch()`, `resetSystemOverlay()`, `stats()`, `close()`); rejected keeping a legacy compatibility wrapper for `Sandbox.create()` or WEBC `extraPkgs`.
- **Why in One Line**: `[Owner Call]` (product owner during architecture alignment) — A single resident Linux VM paradigm eliminates WASIX compatibility hacks and unifies Bash, tool CLIs, and isolated JavaScript on one kernel: `"Refactor in one go and stop providing ephemeral one-shot execution commands."`
- **Expected Payoff & Cost**:
  - *Benefit*: ~50 ms warm command latency, real Debian 13 + Node 24 + Python 3.13 + `uv` + `git`, persistent user packages across chats, and zero Wasmer/WEBC patches.
  - *Cost / Non-goal*: Breaking major version (`2.0.0`); callers must adapt from `Sandbox.create()` to `LinuxMachine.boot()` and from WEBC `extraPkgs` to read-only EROFS tool packs (`packs`).
- **Example (Timeline Scenario)**:
  - `T0`: Host starts and calls `LinuxMachine.boot({ image: { distroPath: 'base-debian.erofs' }, dataDisk: { path: '<appData>/linux-vm/kwdata.img' }, packs: [{ name: 'node24', path: 'pack-node24.erofs' }, { name: 'python313-uv', path: 'pack-python313-uv.erofs' }] })`.
  - `T1 (0.6–3.6 s)`: Debian 13 arm64 boots inline SMP (`worker: false`, 2–4 vCPUs, zram enabled), mounts `/home/user` from `/data/home/user`, and loop-mounts the requested tool packs.
  - `T2`: Chat A runs `pip install pandas` and reads `/workspace/report.csv` (53–225 ms per exec).
  - `T3`: Chat B opens an hour later and runs `python3 -c 'import pandas'` immediately with its own isolated `/workspace` mount and zero re-installation.

### Per-Run `CLONE_NEWPID` + `pivot_root` + `seccomp-BPF` `AF_VSOCK` Isolation in `wasmdbox-enter` [Implicit Condition, Hardcode]

- **Problem**: Sharing one resident Linux kernel across concurrent chat runs exposes two concrete cross-run bypasses if only a mount namespace is used: (1) shared `/proc` allows uid 1000 run B to read `/proc/<A-pid>/root/workspace` and `/proc/<A-pid>/environ`; (2) `unkernel` serves host 9p mounts over `AF_VSOCK` CID 2 port 564, which an unprivileged uid 1000 socket can connect to directly.
- **Decision**: Chose a static C guest launcher (`/usr/libexec/wasmdbox-enter`) that enters per-run `CLONE_NEWPID` (mounting a fresh `/proc`), `CLONE_NEWNS` + `pivot_root` (mirroring only system dirs plus explicit per-run `--bind` roots and private `/tmp`, `/var/tmp`, `/dev/shm`), drops to uid/gid 1000 with `PR_SET_NO_NEW_PRIVS`, and installs a 10-instruction `seccomp-BPF` filter rejecting `socket(AF_VSOCK, ...)` and `socketpair(AF_VSOCK, ...)` with `EACCES` on all unprivileged runs (plus 2-step `CLONE_NEWNET` with `/proc/sys/net/vsock/child_ns_mode=local` for `isolateNetwork: true`); rejected per-run UID pools or separate VMs per chat.
- **Why in One Line**: `[Hard Constraint]` (`claude-opus` and `codex gpt-6.3-astra` Round A review, empirically verified against live VM) — Live probing confirmed uid 1000 could reach host 9p port 564 over `AF_VSOCK` and inspect peer `/proc/<pid>` entries without PID namespace and seccomp isolation: `"Make vsock isolation the default... add a new PID namespace and mount a fresh proc for each run."`
- **Expected Payoff & Cost**:
  - *Benefit*: Concurrent runs share persistent `/home/user` (uid 1000) and system packages while remaining strictly isolated from each other's mounted workspaces, environment secrets, `/proc`, `/tmp`, `/dev/shm`, and raw host 9p vsock shares.
  - *Cost / Non-goal*: Privileged maintenance runs (`privileged: true`) intentionally skip PID/seccomp isolation and receive a root-only system `PATH` (`/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`) to prevent `/home/user/.local/bin` hijacking.
- **Example (Timeline Scenario)**:
  - **Normal flow**: Chat A runs `bash -lc 'ls /workspace'` -> `wasmdbox-enter` creates PID ns (`$$=1`), mounts fresh `/proc`, pivots root with only Chat A's `/workspace`, drops to uid 1000, installs seccomp `AF_VSOCK` filter -> `curl` over TCP/IP works normally.
  - **Attack flow**: Concurrent Chat B tries `ls /proc/<A-pid>/root` -> `ENOENT` (only Chat B's PIDs exist in its `/proc`). Chat B then tries `socket(AF_VSOCK, SOCK_STREAM)` to `(CID=2, port=564)` -> kernel immediately returns `EACCES (errno 13)` from seccomp-BPF.

### Generation-Gated 9p Remounts & Synchronous `GuardedHostFs` [Flying Wire, Workaround]

- **Problem**: `unkernel`'s `kw9p` mounts host directories with `cache=readahead,metatimeout=1000`, so a host-side atomic `rename()` (`edit_file`) can leave the guest reading stale file content for up to 1 second if the same 9p mount superblock is reused.
- **Decision**: Chose to maintain a per-canonical-host-path generation counter (`bumpRootGeneration(hostPath)`) and collision-free JSON mount cache keys (`JSON.stringify([canonical, readOnly, sortedDeny, generation])`) so host mutations force the next command to mount a fresh 9p superblock while older generations retire cleanly when `refCount` reaches 0; rejected adding sleeps or disabling kernel caching globally in upstream `unkernel`.
- **Why in One Line**: `[Workaround]` (remove when `unkernel` exposes `cache=none` or dentry invalidation on `vm.mount()`) — Fresh anonymous `v9fs` superblocks eliminate the 1-second stale-read window immediately without modifying upstream WASM kernel binaries.
- **Expected Payoff & Cost**:
  - *Benefit*: Zero stale reads when host `edit_file` is immediately followed by guest `bash`.
  - *Cost / Non-goal*: Host tools that mutate workspace files must call `machine.bumpRootGeneration(rootHostPath)`.
- **Example (Timeline Scenario)**:
  - `T0`: Bash reads `/workspace/hello.txt` (`"version-1"`) via `/mnt/wasmdbox/r-1-g1`.
  - `T1 (+5 ms)`: Host `edit_file` atomically renames `hello.txt.tmp` -> `hello.txt` (`"version-2"`) and calls `machine.bumpRootGeneration(workspaceHostPath)` (generation `1 -> 2`).
  - `T2 (+10 ms)`: Next Bash command mounts fresh `/mnt/wasmdbox/r-2-g2` and immediately reads `"version-2"`.

### Native `KWSPARS1` 32 GiB Sparse Data Disk & `MemoryFs` Large-Script Bypass [Hardcode, Implicit Condition]

- **Problem**: (1) Gunzipping a raw 32 GiB `.ext4.gz` template took >2 minutes and bloated the package to 33.4 MB; (2) `unkernel` `TTY_MAX_PAYLOAD = 65535` bytes and Linux `MAX_ARG_STRLEN = 128 KiB` reject 200–512 KiB Bash scripts passed in `argv`.
- **Decision**: Chose `unkernel`'s native `KWSPARS1` format (`kwdata-32g.kwsparse.gz`, formatted with `-E lazy_itable_init=1,lazy_journal_init=1` -> 58.5 KiB, materialized in <20 ms via `createImageFromKwsparse`) and routed `bash`/`sh` `-c`/`-lc` scripts >8 KiB through a per-run read-only `MemoryFs` file bound at `/run/wasmdbox/job`; rejected raw gzipped disk templates and `argv` chunking hacks.
- **Why in One Line**: `[Hard Constraint]` (verified in live VM tests and Linux kernel `binfmts.h`) — Eliminating 32 GiB of zero-stream decompression cuts template size 558x and routing >8 KiB scripts via `MemoryFs` clears both the 64 KiB `kwtty` frame cap and the 128 KiB Linux `MAX_ARG_STRLEN` cap.
- **Expected Payoff & Cost**:
  - *Benefit*: 58.5 KiB template asset, <20 ms first-boot sparse disk creation, and reliable 512 KiB script execution.
  - *Cost / Non-goal*: Large `bash -c` scripts execute with `$0 = /run/wasmdbox/job`.
- **Example (Timeline Scenario)**:
  - `T0`: Caller executes a 512 KiB script via `machine.exec(['bash', '-lc', script512k])`.
  - **Without this decision**: `kwtty` rejects the >64 KiB `OPEN` frame (or Linux `execve` returns `E2BIG` at >128 KiB).
  - **With this decision**: `LinuxMachine` writes the script to `/run/wasmdbox/jobs/<runId>.sh`, binds it read-only at `/run/wasmdbox/job` inside the run's pivoted `/run`, executes `bash -l /run/wasmdbox/job`, and deletes the `MemoryFs` file on exit.

### Fail-Closed Private-IP Policy, RFC 5280 ECDSA MITM CA, and Cgroup-Before-Drain Teardown [Implicit Condition]

- **Problem**: (1) Default `network: {}` must not allow guest access to host loopback (`127.0.0.1`), link-local (`169.254.169.254`), or RFC1918 LANs; (2) Python 3.13 enforces OpenSSL `VERIFY_X509_STRICT` requiring `SubjectKeyIdentifier` (SKI) and `AuthorityKeyIdentifier` (AKI) on CA/leaf certificates, which `selfsigned` omits; (3) waiting for stdout EOF before running `cgroup.kill` hangs indefinitely when a background child inherits stdout (`sleep 300 &`).
- **Decision**: Chose to deny loopback/private/link-local/CGNAT/multicast CIDRs by default unless `allowPrivate: true` or explicit CIDR/DNS override is set, mint ephemeral 90-day ECDSA P-256 CA and 7-day leaf certs directly with `@peculiar/x509` (including SKI/AKI), and run fail-closed `wasmdbox-enter --cleanup` (`cgroup.kill` + `populated 0` barrier) immediately after `sub.ended` before awaiting stdout/stderr EOF; rejected `selfsigned` runtime dependency and stdout-first teardown.
- **Why in One Line**: `[Hard Constraint]` (caught by Python 3.13 live E2E test and Round A tri-review from `claude-opus` and `codex gpt-6.3-astra`) — Strict TLS validation, SSRF defense, and deterministic orphan cleanup are non-negotiable security and lifecycle invariants.
- **Expected Payoff & Cost**:
  - *Benefit*: `curl`, Node 24, and Python 3.13 all trust the injected MITM CA automatically; SSRF to host services fails closed by default; background children holding stdout never hang `exec()`.
  - *Cost / Non-goal*: Default `network` enables outbound public internet (unlike v0.4.1's `network: false` default); callers needing zero networking pass `network: false` at boot or `isolateNetwork: true` per run.
- **Example (Timeline Scenario)**:
  - **Normal flow**: Guest runs `python3 -c 'urllib.request.urlopen("https://api.example.com")'` with a leased token -> MITM presents ECDSA leaf with matching AKI -> Python 3.13 verifies chain strictly -> placeholder is replaced on the wire -> lease revokes immediately on TTL or exit.
  - **Edge-case flow**: Guest runs `bash -c 'sleep 300 & echo done'` -> root `bash` exits -> `sub.ended` fires -> host immediately runs `wasmdbox-enter --cleanup <runId>` -> kernel `cgroup.kill` terminates `sleep 300` -> stdout closes EOF -> `exec()` resolves in <100 ms instead of hanging 300 s.

### Slim Base EROFS, Loop-Mounted Modular Packs with `overlayfs` Logical Merging, and Pure-JS npm Packaging [Interface Change, Implicit Condition]

- **Problem**: (1) Baking Node 24, Python 3.13, `uv`, `git`, and optional CLIs into one monolithic 199 MiB EROFS image bloated Git/npm artifacts and forced full rebuilds for any single tool update; (2) mounting each independent `.erofs` pack via `kwblk` hits `unkernel`'s 16-disk block-device limit; (3) physically merging downloaded `.erofs` packs on consumer hosts requires `mkfs.erofs`, which is unavailable natively on macOS and Windows.
- **Decision**: Chose to split guest artifacts into a 62 MiB slim Debian 13 base image (`base-debian.erofs`) plus independent relocatable `.erofs` packs (`pack-node24.erofs`, `pack-python313-uv.erofs`, `pack-git.erofs`, and external CLI packs) published via GitHub Releases (excluding all `.erofs` binaries from Git and the ~112 KiB npm tarball), expose each `.erofs` file to the VM via `ReadOnlyFileFs` + `mount -t erofs -o loop,ro`, and merge packs sharing `overlayTarget` (e.g. `'/opt/wasmdbox'`) inside the guest kernel via read-only Linux `overlayfs` (`1` pack -> read-only `--bind`, `>= 2` packs -> `mount -t overlay -o ro,lowerdir=...`); rejected shipping `.erofs` files in npm, attaching packs as `kwblk` block devices, or requiring host-side `erofs-utils` on macOS/Windows.
- **Why in One Line**: `[Owner Call]` & `[Trade-off]` (product owner + live `unkernel` kernel verification) — Building and caching packs independently in GitHub Actions while logically merging them inside the guest kernel via `loop` + `overlayfs` gives zero-recompression cross-platform composition without touching Git or npm size limits: `"Build them as multiple separate images, and merge them into a single directory after downloading."`
- **Expected Payoff & Cost**:
  - *Benefit*: ~112 KiB pure-JS npm package, independent per-pack CI builds and SHA-256 caching, unlimited pack count beyond the 16-disk `kwblk` cap, hot `mountPack()` / `unmountPack()` without rebooting, and zero host `erofs-utils` dependency on macOS/Windows.
  - *Cost / Non-goal*: Consumers or host application bundlers must download/stage `base-debian.erofs` and desired `pack-*.erofs` files from GitHub Releases alongside the npm SDK.
- **Example (Timeline Scenario)**:
  - `T0 (CI Build)`: `.github/workflows/build-images.yml` builds `base-debian.erofs` (62.1 MiB) and `pack-{node24,python313-uv,git}.erofs` in parallel on `ubuntu-24.04-arm` and publishes them to GitHub Releases; `ci.yml` caches them by `hashFiles('guest/**')` and runs `typecheck`, `test`, all 26 standalone `examples/` (`npm run demo`), and `test:package` across `ubuntu-24.04-arm` and `macos-15`.
  - `T1 (Host Boot on macOS/Windows)`: Host boots `LinuxMachine.boot({ image: { distroPath: 'base-debian.erofs' }, packs: [{ name: 'node24', path: 'pack-node24.erofs' }, { name: 'cli-a', path: 'pack-a.erofs', overlayTarget: '/opt/wasmdbox' }, { name: 'cli-b', path: 'pack-b.erofs', overlayTarget: '/opt/wasmdbox' }] })`.
  - `T2 (Guest Kernel Mount)`: `LinuxMachine` mounts `pack-node24.erofs` via `loop,ro` at `/opt/packs/node24` (linking `/opt/packs/bin/node`), loop-mounts `pack-a` and `pack-b` under `/run/wasmdbox/pack-mnt/*`, and executes a single read-only `overlayfs` mount onto `/opt/wasmdbox` in <40 ms with zero host extraction.
