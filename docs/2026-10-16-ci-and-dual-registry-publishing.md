# CI Validation and Dual-Registry npm Publishing

## Requirement

Establish a release pipeline (`2026-09-29` `b6113a0`, `2026-10-15` `90ea33a`, `2026-10-16` `b43d93f`, `2026-10-17` `eb69280`) that:

1. Validates every PR, `main` push, and `v*` release tag across Ubuntu 24.04, macOS 14, and Windows (including both non-JSPI and `--experimental-wasm-jspi` test runs, outside-repo read-only tarball consumption, and Linux patch ablations).
2. Publishes the exact Linux-verified tarball independently to both public npm (OIDC trusted publishing with provenance) and internal `https://npm.internal.example/` (GitHub Secrets with strict credential hygiene).

## Decision

### 1. Cross-OS Continuous Integration

- [`.github/workflows/ci.yml`](../.github/workflows/ci.yml) runs on `ubuntu-24.04`, `macos-14`, and `windows-latest` using the Node version pinned in [`.nvmrc`](../.nvmrc) (`24.15.0`):
  - `npm ci --ignore-scripts`, `npm run build`, `npm run typecheck`.
  - Full test suite with `--no-experimental-wasm-jspi --test-concurrency=1`, plus JSPI host-trap & runtime lifecycle verification with `--experimental-wasm-jspi --test-concurrency=1 tests/host-traps.test.mjs tests/runtime.test.mjs`. Sequential execution (`--test-concurrency=1`) prevents separate integration files from competing over Wasmer worker pools on hosted runners.
  - All 25 default standalone examples (`npm run demo`), plus Python (`examples/extra-packages/main.js`), persistent guest pnpm install (`npm run demo:install`), and public HTTPS smoke test (`npm run test:proxy:online`).
  - Outside-repository tarball verification (`npm run test:package` via [`scripts/verify-package.mjs`](../scripts/verify-package.mjs)): packs without rebuilding, asserts required files and official `@wasmer/sdk` WASM hashes, asserts `dist/assets/edgejs-keepalive.cjs` and `dist/assets/packages/` are absent, installs with `--ignore-scripts`, marks `node_modules/wasmdbox` read-only, blocks host `fetch`, runs strict TypeScript + JavaScript consumer checks (Node/Python/Bash, host mounts, `/workspace` storage, local WEBC, native HTTPS secret substitution), and writes `.artifacts/npm/wasmdbox-<version>.tgz` and `.artifacts/package-verification.json` (which hashes `docs/ablation.md`).
  - Linux additionally runs `npm run test:ablation` and `node scripts/ablation-parent-deadline.mjs`, and uploads the `npm-package` artifact (retained 14 days).
  - Windows failures block releases identically to Linux and macOS.

### 2. Release Gating and Dual-Registry Publication

- Triggered exclusively by pushing a `v*` tag (pushing `main` alone never publishes) in [`.github/workflows/publish.yml`](../.github/workflows/publish.yml):
  1. [`scripts/release-metadata.mjs`](../scripts/release-metadata.mjs) enforces that the tag matches `package.json` and `package-lock.json` root version and that the tagged commit is an ancestor of `origin/main`. Stable versions get dist-tag `latest`; prereleases (e.g., `0.2.0-rc.1`) get `next`.
  2. Re-runs the full reusable `ci.yml` workflow on the tagged commit.
  3. **Public npm (`publish` job, environment `npm`)**: downloads the Linux `npm-package` artifact, checks tarball SHA-512 against `package-verification.json`, skips idempotently if that exact version already exists with identical integrity (fails if integrity differs), and runs `npm publish ... --ignore-scripts --access public --provenance --tag "$NPM_TAG"` using OIDC (`id-token: write`, no `NPM_TOKEN` secret). Requires npm Trusted Publisher configured for `LocalSandBox/wasmdbox`, workflow `publish.yml`, environment `npm`, with direct `npm publish` enabled.
  4. **Internal registry (`publish-internal` job, environment `npm-internal`)**: runs [`scripts/publish-internal.mjs`](../scripts/publish-internal.mjs) with GitHub Secrets `NPM_SEA_USERNAME` and `NPM_SEA_PASSWORD`.
     - Explicitly masks username, password, Base64 password, and Base64 `username:password` via `::add-mask::`.
     - Verifies tarball SHA-512 against `package-verification.json` before contacting `https://npm.internal.example/`.
     - Writes a temporary host-scoped `.npmrc` outside the checkout using an env-var placeholder (`//npm.internal.example/:_auth=${WASMDBOX_NPM_INTERNAL_AUTH}`), passes credentials only via child env, discards npm stdout/stderr, disables debug logs, overrides `publishConfig.registry` via `--registry=https://npm.internal.example/` with `--ignore-scripts` and no provenance, and cleans temp files in `finally` plus an `always()` workflow step.
     - Supports local smoke tests via `NPM_TAG=internal-smoke` (`^[a-z][a-z0-9-]*$`).
- Both jobs can be retried independently. Licenses preserved and verified in the tarball: `LICENSE` (MIT), `dist/vendor/wasmer-sdk/LICENSE` (Modified MIT), `dist/assets/NOTICE.md`, and `dist/assets/licenses/*`.

### Trade-offs (Why A over B)

- **Single verified Linux tarball published to both registries vs. rebuilding per registry**: Guarantees byte-identical artifacts and matching SHA-512 integrity across public npm and `private npm registry` (the package has no native binary matrix).
- **Idempotent skip on identical integrity, hard fail on mismatch vs. `--force` or blind failure**: Makes GitHub Actions job reruns safe when one registry succeeded and the other failed, while preventing silent artifact drift.

### `[Workaround]` Toolchain Constraints

- **Pin Node `24.15.0` (`.nvmrc`)**: Node `24.14.1` can fail guest WASM compilation with an `exnref` validation error, whereas `24.15.0` passes the full installed-package verification and ships npm `11.12.1` (above npm Trusted Publishing's `11.5.1` minimum).
- **Fixed-path `docs/ablation.md`**: [`scripts/verify-package.mjs:71`](../scripts/verify-package.mjs#L71) computes `ablationDocumentSha256` from `node_modules/wasmdbox/docs/ablation.md`; do not move or delete `docs/ablation.md` without updating the verifier.
