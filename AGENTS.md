# wasmdbox Agent Guide

`wasmdbox` v2 is an ESM TypeScript library providing managed offline resident Linux VMs powered by `pithings/unkernel` for Node.js 24+ with per-execution namespace/cgroup/seccomp isolation, guarded 9p host mounts, and scoped L4/MITM network secrets.

## Toolchain

- Keep `wasmdbox` strictly ESM TypeScript on **Node.js 24.20+** (`.nvmrc` pins `24.24.0`).
- Always run `npm run build` before tests that consume `dist/`.
- Tracked guest source (`guest/wasmdbox-enter.c`, `guest/kw-init`, Dockerfiles) and the 32 GiB `KWSPARS1` sparse template (`assets/distro/kwdata-32g.kwsparse.gz`, shipped in npm) live in the repository. Built `.erofs` images (`assets/distro/base-debian.erofs`, `pack-node24.erofs`, `pack-python313-uv.erofs`, `pack-git.erofs`) are produced via `npm run images:build -- all` (Docker `linux/arm64`), excluded from Git and npm tarballs, and published via GitHub Releases in `.github/workflows/build-images.yml`.

## Verification

- Run `npm run typecheck`, `npm test` (`tests/unit.test.mjs` + `tests/machine.test.mjs`), `npm run demo` (26 standalone syntax-highlighted scenarios under `examples/`), and `npm run test:package` (`scripts/verify-package.mjs` outside-repo offline tarball verification) on every substantive change.

## Progressive-Disclosure Guides

Before changing files, read every guide whose row matches the task:

| Must read when working on | Guide |
| --- | --- |
| Any substantive change (pre-task domain context & mandatory post-task 5-part decision check) | [Documentation governance](docs/agent-guides/documentation-governance.md) |
| Public errors, deadlines, secret/CA isolation, host mounts, or fail-closed networking | [API, mounts, and security](docs/agent-guides/api-mounts-and-security.md) |
| Build/test commands or packaging verification | [Verification and packaging](docs/agent-guides/verification-and-packaging.md) |

Before changing an existing domain, check the [dated decision index](docs/index.md) (newest first) and read [Unkernel Resident LinuxMachine Runtime (wasmdbox v2)](docs/2026-12-16-unkernel-resident-machine.md) alongside live code.
