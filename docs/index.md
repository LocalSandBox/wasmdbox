# Engineering Decision Index

Live code and tests define current runtime behavior. These dated documents preserve durable requirements, key decisions, rejected options, and intentional workarounds; read them as decision context rather than implementation specifications.

`Status` describes whether a document's decisions remain current. `Supersedes` names an older dated document only when the newer document changes the same decision.

| Document | Status | Supersedes | Scope |
| --- | --- | --- | --- |
| [Precompiled Unchecked-Hash Python 3.13 Bytecode and Deterministic EROFS UUIDs (`images-v2.0.1`)](2026-12-18-erofs-bytecode-precompilation-and-determinism.md) | Current | — | Precompiled `-o 0` `unchecked-hash` `.pyc` in `pack-python313-uv.erofs` immune to `mkfs.erofs -T 0` (~20x Python import speedup), `-I -B` version probe, fixed all-zero `-U` EROFS UUIDs across all four base/runtime Dockerfiles |
| [Bounded 9p Idle-Mount LRU Eviction and Protocol-Boundary Hardening (v2.0.1)](2026-12-17-mount-lru-and-protocol-boundaries.md) | Current | — | 32-slot LRU idle 9p mount eviction + guest `rmdir`, in-flight waiter ref reservation, host `dev:ino` recreated-root auto-retire, non-fatal `RangeError` `INVALID_OPTIONS` boundary, clean UTF-8 truncation, MITM 128-cert concurrent cap, pre-connect socket abort & `{ deny }` literal-IP policy |
| [Unkernel Resident LinuxMachine Runtime (wasmdbox v2)](2026-12-16-unkernel-resident-machine.md) | Current | `2026-10-17-runtime-lifecycle-and-host-traps.md`, `2026-10-16-bundled-runtime-and-extra-packages.md`, `2026-10-16-ci-and-dual-registry-publishing.md`, `2026-10-15-host-mounts-and-private-runtime-storage.md` | Resident Debian 13 `unkernel` VM, modular EROFS packs & `overlayTarget` merging, `wasmdbox-enter` PID/mount/seccomp/cgroup isolation, generation-gated 9p mounts, `KWSPARS1` data disk, L4/MITM ECDSA CA, pure-JS npm tarball & ARM64 CI |
| [Runtime Lifecycle and Host Traps](2026-10-17-runtime-lifecycle-and-host-traps.md) | Superseded | — | Legacy Wasmer active guest teardown, pending-spawn guard, parent deadlines, Wasmer host-trap & JSPI workaround |
| [Bundled Runtime, Extra Packages, and Persistent Guest Installs](2026-10-16-bundled-runtime-and-extra-packages.md) | Superseded | — | Legacy self-contained chunked WEBC runtime, `extraPkgs` WEBC v3 admission, worker `fetch` block, guest `pnpm` installs |
| [CI Validation and Dual-Registry npm Publishing](2026-10-16-ci-and-dual-registry-publishing.md) | Superseded | — | Legacy Wasmer cross-OS CI matrix, patch ablation verification, OIDC npm & private registry publishing |
| [Host Directory Mounts and Private Runtime Storage](2026-10-15-host-mounts-and-private-runtime-storage.md) | Superseded | — | Legacy Wasmer host mount RPC/sync bridge, `/workspace` `storageHost`, `denyWritePaths`, `/.wasmdbox` CA mount, Windows gates |
