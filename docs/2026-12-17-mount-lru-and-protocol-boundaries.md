# Bounded 9p Idle-Mount LRU Eviction and Protocol-Boundary Hardening (v2.0.1)

## Requirement

- Bound host-side `GuardedHostFs` and guest-side `/mnt/wasmdbox/r-*` 9p mount accumulation across long-running resident VM sessions that open dozens or hundreds of distinct workspace and temporary directories without interrupting active concurrent commands.
- Guarantee race-free mount lifecycles when `bumpRootGeneration()` or host directory deletion/recreation (`rm -rf` + `mkdir` with a new inode) interleaves with concurrent `acquire()` calls.
- Prevent single-call oversized `kwtty` `OPEN` frames (`> 65 KiB` environment payloads), partial UTF-8 bytes at `outputBytes` truncation limits, concurrent MITM certificate cache bursts, pre-connect TCP cancellation, and `{ deny }` literal-IP checks from degrading resident VM health or leaking state.

## Decision

### Bounded 32-Slot LRU Idle 9p Mount Eviction, In-Flight Waiter Pre-Reservation, and Host Inode Identity [Hardcode, Implicit Condition, Flying Wire]

- **Problem**: On a resident `LinuxMachine`, each chat session mounts a distinct host workspace and session temporary directory over `unkernel`'s shared 9p-over-vsock channel. Keeping every historical 9p superblock mounted forever causes `/proc/1/mountinfo`, `/mnt/wasmdbox/r-*` directories, and per-run `unshare(CLONE_NEWNS)` mount-table cloning work to grow monotonically; meanwhile, incrementing `refCount` after inserting a newly mounted entry into `#mounts` allowed a concurrent `bumpGeneration()` or eviction check to unmount an in-flight mount before awaiting callers used it, and deleting/recreating a host directory at the same path without calling `bumpRootGeneration()` triggered `GuardedHostFs` root-replacement `EPERM`.
- **Decision**: Chose synchronous LRU eviction of `refCount === 0` mounts in `RootMountManager` capped at `MAX_IDLE_ROOT_MOUNTS = 32` (removing guest `/mnt/wasmdbox/r-*` mountpoints on retire and bounding `#rootGenerations` history at `256`), pre-reserving `refCount: pendingRecord.waiters` before publishing new mounts to `#mounts`, including host `dev:ino` (`rootIdentity`) in the mount cache key while auto-retiring superseded inodes, and validating all ancestor prefixes plus `MAX_VIRTUAL_ROOT_BINDS = 32` in `validateGuestVirtualRootSet`; rejected background GC polling timers and multi-tier `rmdir` retry queues.
- **Why in One Line**: `[Trade-off]` (product owner scalability audit + `codex gpt-6.3-astra` Wave-3 review filtered through Minimalist Engineering Principles) — Bounding idle 9p mounts synchronously at `acquire()`/`release()` keeps global guest mount tables small and eliminates recreated-directory `EPERM` traps in ~25 lines with zero background timers: `"If I open many chats, could dynamic mounts accumulate indefinitely?"`
- **Expected Payoff & Cost**:
  - *Benefit*: Steady-state `mountedRoots <= 32`, `/proc/1/mountinfo` `r-*` count `<= 32`, and `/mnt/wasmdbox` directory count `<= 32` across 65+ distinct sessions (130+ unique host directories) with stable ~12–15 ms warm mount reuse and automatic hot-remounting when an evicted session resumes.
  - *Cost / Non-goal*: If >32 concurrent commands actively hold distinct mounts at the exact same instant (`refCount > 0`), active mounts are never evicted mid-flight and drain back to `<= 32` immediately as those commands release.
- **Example (Timeline Scenario)**:
  - `T0`: Sessions `1..65` sequentially and concurrently execute commands with unique `/workspace` and `/tmp-files` host paths (130 unique 9p mounts).
  - **Without this decision (Old)**: All 130 9p superblocks and `/mnt/wasmdbox/r-1..r-130` directories remain mounted forever in PID 1's mount namespace; if Session 5 deletes and recreates its host `/tmp-files` directory, the next command hits cached `GuardedHostFs` `EPERM: Host mount root was replaced`.
  - **With this decision (Chosen)**: As idle mounts exceed `32`, `RootMountManager` drains writes, unmounts the oldest `refCount === 0` 9p superblocks, and removes their `/mnt/wasmdbox/r-*` directories (`mountedRoots = 32`); when Session 1 runs again, it transparently hot-mounts `/mnt/wasmdbox/r-131-g1`, and when a recreated `/tmp-files` directory has a new `dev:ino`, `acquire()` retires the stale inode entry automatically.

### Non-Fatal `RangeError` Boundary for Oversized `kwtty` Frames and Clean UTF-8 Stream Truncation [Interface Change, Implicit Condition]

- **Problem**: (1) While large shell scripts (`> 8 KiB`) and large `argv` (`> 32 KiB`) are staged via `MemoryFs`, passing `> 65 KiB` of environment variables exceeds `unkernel`'s 65,535-byte `kwtty` `OPEN` payload cap and throws a `RangeError`, which previously fell into the generic `MACHINE_FAILED` catch branch and caused consumers to treat the entire VM as dead; (2) calling `TextDecoder.decode()` unconditionally after truncating stdout/stderr at `outputBytes` flushed incomplete trailing multi-byte UTF-8 sequences as `U+FFFD` replacement characters.
- **Decision**: Chose to classify `RangeError` at the `vm.spawn` boundary as `MachineError('INVALID_OPTIONS')` leaving the resident VM healthy, and flush trailing `TextDecoder` state only when `!truncated` (`if (decoder && !truncated)`); rejected duplicating `unkernel`'s internal binary `kwtty` frame serializer on the host to pre-estimate frame byte lengths.
- **Why in One Line**: `[Trade-off]` (`codex gpt-6.3-astra` Wave-3 review + Critical Firewall simplification) — Catching `RangeError` at the `vm.spawn` boundary and skipping final decoder flush on truncated streams isolates caller input errors and eliminates trailing `U+FFFD` corruption in 4 lines without coupling to `unkernel` wire internals.
- **Expected Payoff & Cost**:
  - *Benefit*: Oversized `env` calls fail fast per call without rebooting the shared VM, and multi-byte CJK/Emoji output truncated at `16 KiB` or `512 KiB` never emits corrupted trailing `U+FFFD` characters.
  - *Cost / Non-goal*: When `outputBytes` slices through the middle of a 3- or 4-byte UTF-8 codepoint, `stdout` cleanly omits those 1–3 partial tail bytes (e.g., returning `16,381` valid UTF-8 bytes for a `16,384`-byte cap).
- **Example (Timeline Scenario)**:
  - `T0`: Caller passes `env: { HUGE_ENV: 'E'.repeat(70_000) }` -> `machine.exec()` rejects immediately with `MachineError('INVALID_OPTIONS')`; `T1 (+2 ms)`: next `machine.exec(['echo', 'healthy'])` succeeds on the same VM without reboot.
  - `T2`: Guest writes `'A'.repeat(16381) + '🚀'` under `outputBytes: 16384` -> `stdoutTruncated` is `true`, `stdout` is `'A'.repeat(16381)` (`16,381` bytes), and `stdout.includes('\uFFFD')` is `false`.

### MITM Leaf Cache Resurrection Guard, Pre-Connect Socket Cancellation, and Deny-Only Literal-IP Policy [Implicit Condition]

- **Problem**: (1) In `createMitmCa`, concurrent cache hits awaiting `cached.promise` re-inserted `cached` into `leaves` without verifying it was still present, resurrecting entries evicted while `await` was suspended and allowing `leaves.size` to exceed `MAX_LEAF_CERTIFICATES = 128`; (2) `net-backend.ts` registered outbound TCP sockets for cancellation only after `'connect'`, leaving slow handshakes open until the 20 s socket timeout when a guest stream or credential lease aborted early; (3) `policy.ts` skipped `checkAddress` inside `checkHost()` when `allow` was omitted (`undefined`) even if `deny` CIDRs were configured or `allowPrivate` was `false`.
- **Decision**: Chose to refresh `leaves` LRU order only when `leaves.get(host) === cached`, track `connectingSocket` immediately upon `net.createConnection()` so pre-connect abort destroys the socket at once, and enforce `checkAddress` in `checkHost()` for all literal IP hosts regardless of whether `allow` is defined; rejected unbounded concurrent ECDSA keygen queues.
- **Why in One Line**: `[Hard Constraint]` (`codex gpt-6.3-astra` Wave-3 security & resource audit) — Enforcing cache caps under concurrency, tearing down pre-connect sockets on revocation, and checking literal IPs when `allow` is omitted close memory, revocation, and SSRF policy gaps at the host network boundary.
- **Expected Payoff & Cost**:
  - *Benefit*: MITM leaf cache strictly stays `<= 128` under concurrent bursts, aborted pre-connect sockets close immediately, and `{ deny: [...] }` policies block literal private/denied IPs consistently.
  - *Cost / Non-goal*: More than `128` simultaneous cold-host ECDSA keygens in the exact same tick still intentionally fail closed with `Certificate cache is busy` to prevent CPU exhaustion, recovering immediately once in-flight keygens resolve.
- **Example (Timeline Scenario)**:
  - **Normal flow**: Guest makes waved concurrent HTTPS requests across 180 distinct hosts -> oldest ready leaf certs are evicted cleanly and the 128 most recent hosts return exact cached `LeafCert` instances (`leaves.size === 128`).
  - **Edge-case / policy flow**: Policy is initialized with `createPolicy({ deny: ['203.0.113.0/24'] })` (`allow` omitted) -> guest connects to literal `203.0.113.42` or `127.0.0.1` -> `checkHost()` invokes `checkAddress()` immediately and blocks the connection before opening any socket.
