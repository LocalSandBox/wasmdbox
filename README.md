# wasmdbox

Managed resident Linux virtual machines powered by `pithings/unkernel` (`unkernel`) for Node.js 24+ with per-execution namespace/cgroup/seccomp isolation, guarded host directory mounts, persistent user storage, and L4/MITM scoped network secrets.

## Requirements

- **Node.js 24.20+** (JSPI `WebAssembly.Suspending` / `WebAssembly.promising` enabled by default).
- The 32 GiB sparse ext4 template (`assets/distro/kwdata-32g.kwsparse.gz`, ~59 KiB) is bundled in the npm package. Read-only EROFS images (`base-debian.erofs` + independent tool packs such as `pack-node24.erofs`, `pack-python313-uv.erofs`, `pack-git.erofs`, and CLI packs) are built via `npm run images:build` / GitHub Actions Releases and passed at boot or hot-mounted at runtime.

## Quick Start

```ts
import { LinuxMachine } from 'wasmdbox';

const machine = await LinuxMachine.boot({
  image: { distroPath: '/path/to/base-debian.erofs' },
  dataDisk: { path: '/path/to/kwdata.img' },
  packs: [
    { name: 'node24', path: '/path/to/pack-node24.erofs' },
    { name: 'python313-uv', path: '/path/to/pack-python313-uv.erofs' },
    { name: 'git', path: '/path/to/pack-git.erofs' },
    // Multiple independent CLI packs can be logically merged into one read-only directory via overlayfs:
    { name: 'gws', path: '/path/to/pack-gws.erofs', overlayTarget: '/opt/wasmdbox' },
    { name: 'jira', path: '/path/to/pack-jira.erofs', overlayTarget: '/opt/wasmdbox' },
  ],
});

const result = await machine.exec(['bash', '-lc', 'node -v && python3 --version && git --version'], {
  roots: {
    '/workspace': {
      hostPath: '/path/to/project',
      denyWritePaths: ['.protected'],
    },
  },
});

console.log(result.stdout);
await machine.close();
```

## Core Capabilities

- **Single Resident Linux VM (`LinuxMachine`)**: Boots Debian 13 arm64 inline SMP (`worker: false`, 2–4 vCPUs, 2048–4096 MiB RAM, `zram` enabled) in ~0.6–3.6 s with ~50 ms command execution latency.
- **Persistent User Environment**: 32 GiB sparse ext4 `kwdata.img` (exclusive cross-process lock) persists `apt`/`pip`/`uv`/`npm` installs and `/home/user` across chats and restarts. `resetSystemOverlay()` marks the system overlay for discard on next reboot while preserving `/home/user`.
- **Per-Run Isolation (`wasmdbox-enter`)**:
  - `CLONE_NEWPID` + fresh `/proc` hides other concurrent runs' processes, mounts, and environment variables.
  - `CLONE_NEWNS` + `pivot_root` exposes only explicitly mounted `roots` plus private `/tmp`, `/var/tmp`, and `/dev/shm`.
  - Unprivileged uid/gid 1000 + `PR_SET_NO_NEW_PRIVS` + 10-instruction `seccomp-BPF` blocking `AF_VSOCK` prevents direct access to host 9p/kwtty sockets.
  - Per-run cgroup v2 (`memory.max`, `pids.max`) + fail-closed `cgroup.kill` barrier before stdout drain guarantees orphaned descendants are dead before `exec()` resolves.
  - `isolateNetwork: true` uses 2-step `CLONE_NEWNET` (`child_ns_mode=local`) to block both IP networking and `AF_VSOCK` for zero-network code execution.
- **Guarded Host Mounts & Cache Coherence**: `GuardedHostFs` enforces read-only mounts, case/Unicode-normalized `denyWritePaths`, symlink/hardlink rejection, and Windows reserved-name checks. Call `machine.bumpRootGeneration(hostPath)` after host mutations to bypass 9p's 1-second metadata cache.
- **Fail-Closed L4/MITM Networking & Dynamic Credential Leases**:
  - Blocks loopback, link-local, RFC1918, CGNAT, and multicast IPs by default unless `allowPrivate: true` or explicit CIDR/DNS override is configured.
  - Pre-checks domain allowlists before host DNS resolution to prevent DNS exfiltration.
  - Ephemeral 90-day ECDSA P-256 CA + 7-day leaf certs with RFC 5280 SKI/AKI (trusted automatically by `curl`, Node 24, and Python 3.13 `VERIFY_X509_STRICT`).
  - Dynamic `grantCredentials()` leases substitute 128-byte placeholders in streaming HTTP/1.1 headers and bodies and abort live streams immediately upon `revoke()` or TTL expiry.

## Development & Verification

```bash
# Build slim Debian 13 arm64 base EROFS + independent runtime packs (requires Docker):
npm run images:build -- all
npm run typecheck
npm run build
npm test
npm run demo
npm run test:package
```
