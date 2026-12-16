# Verification, Examples, and Packaging

## Build and Test Commands

- Run all commands with **Node.js 24.20+** (`.nvmrc` pins `24.24.0`; JSPI is enabled by default).
- Build the slim Debian 13 arm64 base image and modular runtime packs locally via `npm run images:build -- all` (requires Docker with `linux/arm64` support) before running integration tests or examples if `assets/distro/*.erofs` are absent.
- Always run `npm run build` before running tests or examples that consume `dist/`.
- On every substantive change, run:
  - `npm run typecheck`
  - `npm test` (`tests/unit.test.mjs` + `tests/machine.test.mjs`, executed with `--test-concurrency=1`)
  - `npm run demo` (all 26 standalone syntax-highlighted scenarios under `examples/`)
  - `npm run test:package` (`scripts/verify-package.mjs` outside-repo `--ignore-scripts` read-only tarball consumer verification)

## Standalone Examples

- Keep standalone examples under `examples/<scenario>/` self-contained with syntax-highlighted host (`main.js`) and guest (`guest.cjs` / `guest.py`) files plus local `fixtures/` when needed.
- Examples must import the public `'wasmdbox'` package entrypoint (never internal `src/internal/*` modules).

## Published Tarball Contract

- The published npm tarball is pure ESM JavaScript + TypeScript declarations (`dist/**`), `assets/distro-manifest.json`, and the compressed 32 GiB sparse ext4 template (`assets/distro/kwdata-32g.kwsparse.gz`, ~59 KiB).
- Never bundle `.erofs` or `.webc` images into Git or the npm tarball; `.erofs` base and runtime pack artifacts are built and published through `.github/workflows/build-images.yml` GitHub Releases.
