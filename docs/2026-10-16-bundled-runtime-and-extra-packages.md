# Bundled Runtime, Extra Packages, and Persistent Guest Installs

## Requirement

This document records the self-contained runtime packaging migration (`2026-10-16` `b43d93f`) and persistent guest package installation contract (`2026-10-14` `a442bf0`):

1. **Zero-network sandbox creation**: Ship EdgeJS `0.2.5`, Python `3.13.20`, Bash `1.0.25`, and Coreutils `1.0.27` in one self-contained WEBC inside the npm package so `Sandbox.create()` never queries a registry, downloads runtime assets, writes to the installed SDK directory, or requires `Sandbox.prepare()` / `cacheDir` / `postinstall`.
2. **Self-contained `extraPkgs` admission**: Accept only caller-owned `Uint8Array` bytes (WEBC v3 or raw WASI) and reject external dependencies locally before calling Wasmer, while blocking stock Wasmer host `fetch` fallbacks inside sandbox workers.
3. **Persistent guest package installs**: Support installing pure-JS npm packages via guest `pnpm` into a writable host mount and reusing them later from a read-only, network-disabled sandbox without relying on host symlinks or hardlinks.

## Decision

### 1. Self-Contained Chunked WEBC Runtime & Breaking API Changes

- **Chunked git-friendly asset layout**: [`assets/runtime-lock.json`](../assets/runtime-lock.json) (`schemaVersion: 2`) pins source versions, URLs, original manifests, dependency constraints, licenses (`assets/NOTICE.md`, `assets/licenses/*`), the `bundleTool` (Wasmer CLI `7.4.2`), and the assembled ~154 MiB WEBC split into `<= 48 MiB` ordered chunks (`assets/runtime/runtime-*.bin`, staying under GitHub's per-file limit).
- **Zero-copy integrity-verified loading**: [`readBundledRuntime()`](../src/internal/runtime-resource.ts#L8-L43) preallocates one buffer and incrementally verifies both per-chunk and whole-container SHA-256 digests directly into that buffer without writing to the installed package directory.
- **Breaking API removals**:
  - `Sandbox.prepare()`, `PrepareOptions`, and `cacheDir` are removed; passing `cacheDir` to `Sandbox.create()` fails immediately with `SandboxError('INVALID_OPTIONS')` ([`src/sandbox.ts:61`](../src/sandbox.ts#L61)). Old downloaded caches are ignored and never deleted.
  - Node, Python, Bash, and Coreutils are always bundled as one provider per command (94 original command definitions including `pip`, `npm`, `pnpm`, and `[`). Use `exec(..., { package: 'default' })` when an extra package exports a conflicting command name (`COMMAND_AMBIGUOUS`); `package` accepts only `'default'` ([`src/internal/sandbox-worker.ts:126-132`](../src/internal/sandbox-worker.ts#L126-L132)).
- **Build vs. maintainer update separation**:
  - `npm run build` ([`scripts/build.mjs`](../scripts/build.mjs)) verifies committed runtime assets once via [`scripts/runtime-assets.mjs`](../scripts/runtime-assets.mjs) and copies them into `dist/assets/`. Neither Rust nor the Wasmer CLI is needed.
  - Maintainers updating bundled packages edit `assets/runtime-lock.json` and `assets/licenses/`, run `npm run runtime:update` (downloads locked sources to ignored `.artifacts/runtime-sources`), install the locked Wasmer CLI (`bundleTool`), and run `npm run runtime:bundle` ([`scripts/bundle-runtime.mjs`](../scripts/bundle-runtime.mjs)). The recipe refuses duplicate commands/atoms/mounts, normalizes resource timestamps, preserves command annotations, and records CLI-detected WASM feature diffs in `runtime.featureChanges` (e.g., Bash `multi-memory` annotation with unchanged WASM bytes).

### 2. Extra Package Admission & Worker `fetch` Isolation

- **Caller byte snapshots**: [`Sandbox.create()`](../src/sandbox.ts#L66-L85) rejects string/URL/path `extraPkgs` with `INVALID_OPTIONS` before worker startup and snapshots each `Uint8Array` view (`new Uint8Array(pkg)`) before yielding, without detaching caller buffers. Identical byte payloads (including bytes matching the bundled runtime) are deduplicated by SHA-256 ([`src/internal/bundled-packages.ts:21-28`](../src/internal/bundled-packages.ts#L21-L28)).
- **Local WEBC v3 admission check**: Before calling `client.packages.loadMany()`, [`assertSelfContained()`](../src/internal/webc.ts#L31-L57) allows raw WASI modules and validates WEBC v3 indexed manifests, rejecting nonempty `use` maps, external `atom.dependency` references, external `package.fs[].from` mappings, duplicate CBOR keys, and metadata exceeding 4 MiB or 32 nesting levels (`CREATE_FAILED`). External dependencies are rejected even if supplied in another `extraPkgs` entry or present in the built-in runtime.
- **Worker `fetch` preload**: [`Sandbox`](../src/sandbox.ts#L43-L46) spawns the supervisor worker with `--import ./internal/package-fetch.js` ([`src/internal/package-fetch.ts`](../src/internal/package-fetch.ts)), which overrides `globalThis.fetch` to throw inside the supervisor and inherited Wasmer workers (blocking stock engine HTTP fallback when a guest executes a dependency-bearing WEBC from its filesystem) while leaving the caller's main realm untouched. Guest networking still flows through the managed TCP proxy.

### 3. Persistent Guest `pnpm` Installation Pattern

- Demonstrated in [`examples/package-install/main.js`](../examples/package-install/main.js) (`npm run demo:install`):
  1. An installer sandbox mounts `.artifacts/package-install/` writable at `/mounted` with `network: { allow: ['registry.npmjs.org'] }` and runs `pnpm --dir=/mounted add is-number@7.0.0 --save-exact --ignore-scripts`.
  2. After closing the installer sandbox, a second sandbox mounts the same host directory `readOnly: true` with `network: false` (zero host or guest network access — runtime loading is fully bundled) and `require('/mounted/node_modules/is-number')`.
- Guest `pnpm` uses `node-linker=hoisted` and `package-import-method=copy` so installed files avoid host symlinks and hardlinks (which the mount adapter rejects); pnpm's store stays in virtual `/tmp` while `package.json`, `pnpm-lock.yaml`, and `node_modules` persist on the host. Native addons and lifecycle scripts are out of scope.

### Trade-offs (Why A over B)

- **Single pre-assembled self-contained WEBC + official npm Wasmer engine vs. patching Wasmer's dependency resolver**: Avoids maintaining a custom Rust/WASM engine rebuild (`engine:rebuild`), preserves byte-identical official `@wasmer/sdk@0.19.1` WASM, and guarantees offline sandbox startup.
- **Hard rejection of dependency-bearing `extraPkgs` vs. runtime dependency resolution**: Keeps `wasmdbox` out of package-registry resolution and forces callers to bundle dependency closures ahead of time with the official Wasmer CLI.
- **Worker `--import` preload disabling `fetch` vs. patching Wasmer SDK network internals**: Enforces zero host package fetches across both the supervisor and nested engine workers without adding more upstream SDK patch anchors.

### `[Workaround]` Known Limitations

- **Direct `pnpm` child stdout capture from Node/Python**: Pre-existing EdgeJS/WASIX issue where spawning `pnpm` directly as a child from guest Node or Python can capture empty stdout. Calling `pnpm` directly via `sandbox.exec(['pnpm', ...])` or through `bash -c` works; invoking the pnpm script through Node also requires setting `HOME`.
- **WASIX Bash multiline `node -e` parsing**: Bundled WASIX Bash can return exit code `0` without executing multiline JS inside quoted `node -e` arguments. Write a guest script file (e.g., `/tmp/script.cjs`) or pass `exec(['node', '-e', source])` directly without Bash.
