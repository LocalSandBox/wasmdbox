# Runtime, Patching, and Bundled Assets

- Keep `wasmdbox` strictly ESM TypeScript on **Node.js 24+** (`.nvmrc` pins `24.15.0`; avoid `24.14.1` `exnref` WASM bugs).
- Never mutate `node_modules/@wasmer/sdk` or add consumer `postinstall` scripts. Apply upstream SDK edits only at build time against SHA-256-verified pristine `@wasmer/sdk` files into `dist/vendor/wasmer-sdk/` via `scripts/vendor-sdk.mjs` and exact, unique anchors under `patches/`.
- Keep the official npm `@wasmer/sdk` WASM binary byte-identical (no custom engine rebuilds) and keep upstream `.d.ts` files unmodified; load private patched modules via runtime URL imports in `src/internal/`.
- Keep sandbox startup 100% offline: never reintroduce `Sandbox.prepare()`, `cacheDir`, or host registry fetches. Maintain `src/internal/package-fetch.ts` worker preload and `assertSelfContained()` WEBC v3 admission before `client.packages.loadMany()`.
- Every upstream SDK or runtime dependency bump requires regenerating integrity hashes, updating `assets/runtime-lock.json` via explicit maintainer commands (`runtime:update` / `runtime:bundle`), and rerunning unpatched regressions plus `npm run test:ablation` and `scripts/ablation-parent-deadline.mjs`.
