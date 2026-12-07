# Verification, Examples, and Packaging

## Build and Test Commands

- Always run `npm run build` before tests or examples that consume `dist/`.
- Run `npm run runtime:verify` and `npm run typecheck` on every change; run targeted `node --test` suites with `--test-concurrency=1` so parallel test files do not exhaust Wasmer worker pools.
- When changing runtime lifecycle, traps, or SDK patches, test under **both**:
  - `node --no-experimental-wasm-jspi --test --test-concurrency=1 tests/*.test.mjs`
  - `node --experimental-wasm-jspi --test --test-concurrency=1 tests/host-traps.test.mjs tests/runtime.test.mjs`
  - plus `npm run test:ablation` and `node scripts/ablation-parent-deadline.mjs`
- Before releasing or changing packaging, exports, or assets, run `npm run demo` (all 25 local examples) and `npm run test:package` (outside-repo `--ignore-scripts` read-only install check).

## Examples

- Keep standalone examples under `examples/` self-contained (separate guest files and local fixtures; never import internal `src/internal/` modules from examples).

## Fixed-Path Tooling and Contract Files

Do not move or rename:

- `docs/ablation.md` (`scripts/verify-package.mjs`)
- `assets/NOTICE.md`, `assets/runtime-lock.json`, `assets/licenses/*`, `assets/runtime/runtime-*.bin` (`scripts/runtime-assets.mjs`, `scripts/bundle-runtime.mjs`, `scripts/verify-package.mjs`)
- `patches/wasmer-sdk-0.19.1.integrity.json` (`scripts/vendor-sdk.mjs`, `scripts/verify-package.mjs`)
- `examples/local-package/hello.webc` (`scripts/verify-package.mjs`)
