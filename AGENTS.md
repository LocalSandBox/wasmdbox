# wasmdbox Agent Engineering Guide

Timeless, repo-wide engineering rules. Feature specs and domain decisions live in flat English docs under `docs/` (indexed at the end).

## Documentation & Decision Governance

- **Code is the single source of truth**: Live code and tests define current runtime behavior. Dated docs
  under `docs/` preserve original intent, requirements, decision rationale ("why A over B"), edge-case
  assumptions, and `[Workaround]` context to inform future decisions—never override live code to match a stale doc.
- **Golden Rule — Latest Date Wins (Append-Only)**: Dated docs (`docs/yyyy-mm-dd-<short-brief>.md`) are
  append-only snapshots. Unless an older doc has a critical/dangerous pitfall, prefer strictly append-only—create
  a new dated doc stating what prior intent/decision changed instead of back-editing merged docs (edit only
  within the same unmerged MR/PR). On conflicts, the newer `yyyy-mm-dd` superseding doc wins.
- **Clarify intent & mandatory post-task check**: User intent especially includes decisions, preferences,
  and trade-offs stated directly in messages exchanged between the user and the agent; when intent is too
  ambiguous to document clearly, ask the user to clarify first. Before finishing any substantive change,
  explicitly check whether it introduces non-obvious, unexpected, or non-standard product behavior,
  `[Workaround]` compromises, edge-case assumptions, or "why A over B" trade-offs—when in doubt whether an
  intent or decision belongs in docs, write it down (documenting is better than omitting). Capture it in a
  new `docs/yyyy-mm-dd-<short-brief>.md` (`## Requirement`, `## Decision`) and index it at the end of this file.
- **Keep `AGENTS.md` lean**: Keep `AGENTS.md` <= ~130 lines (Codex CLI truncates past 32 KB) for timeless,
  repo-wide rules only. Never auto-append feature PRDs, endpoint specs, constants, or one-off workarounds;
  propose reusable rule updates to the user and prune stale/duplicate items together.
- **On-demand reading**: Before changing an existing domain or integration, check `## Domain & Feature Docs`
  at the end of this file (newest first) and read relevant `docs/*.md` for decision context alongside live code.

## Runtime, Patching & Bundled Assets

- Keep `wasmdbox` strictly ESM TypeScript on **Node.js 24+** (`.nvmrc` pins `24.15.0`; avoid `24.14.1` `exnref` WASM bugs).
- Never mutate `node_modules/@wasmer/sdk` or add consumer `postinstall` scripts. Apply upstream SDK edits
  only at build time against SHA-256-verified pristine `@wasmer/sdk` files into `dist/vendor/wasmer-sdk/`
  via `scripts/vendor-sdk.mjs` and exact, unique anchors under `patches/`.
- Keep the official npm `@wasmer/sdk` WASM binary byte-identical (no custom engine rebuilds) and keep
  upstream `.d.ts` files unmodified; load private patched modules via runtime URL imports in `src/internal/`.
- Keep sandbox startup 100% offline: never reintroduce `Sandbox.prepare()`, `cacheDir`, or host registry
  fetches. Maintain `src/internal/package-fetch.ts` worker preload and `assertSelfContained()` WEBC v3
  admission before `client.packages.loadMany()`.
- Every upstream SDK or runtime dependency bump requires regenerating integrity hashes, updating
  `assets/runtime-lock.json` via explicit maintainer commands (`runtime:update` / `runtime:bundle`), and
  rerunning unpatched regressions plus `npm run test:ablation` and `scripts/ablation-parent-deadline.mjs`.

## Public API, Mounts & Network Security

- Keep `SandboxError` and `CommandError` extending `Error` directly (neither extends the other) and enforce
  command deadlines and cancellation grace periods in the parent realm (`src/sandbox.ts`), never relying
  solely on the guest worker.
- Keep all secret values and proxy CA private keys inside the host closure (`src/internal/proxy.ts`);
  redact secret values and host mount paths in worker diagnostics (`src/internal/sandbox-worker.ts`).
- Never write SDK-managed files into `/workspace`. Private CA trust must stay on the Symbol-gated
  read-only `/.wasmdbox` mount backed by a parent-owned temp directory cleaned up after worker exit.
- Reject host symlinks, multi-hardlink files, special files, path traversal, overlapping mounts, and
  Windows reserved names/ADS in `src/internal/node-host-filesystem.ts`. Never retry oversized mutating
  filesystem RPCs (only `readDir` may grow its SharedArrayBuffer up to 32 MiB).
- Enforce fail-closed networking: an unavailable proxy must never fall back to direct connections,
  MITM must verify SOCKS target / SNI / Host agreement, and `network.ports` intersects host allow/deny rules.

## Verification & Build Hygiene

- Always run `npm run build` before tests or examples that consume `dist/`.
- Run `npm run runtime:verify` and `npm run typecheck` on every change; run targeted `node --test` suites
  with `--test-concurrency=1` so parallel test files do not exhaust Wasmer worker pools.
- When changing runtime lifecycle, traps, or SDK patches, test under **both**
  `node --no-experimental-wasm-jspi --test --test-concurrency=1 tests/*.test.mjs` and
  `node --experimental-wasm-jspi --test --test-concurrency=1 tests/host-traps.test.mjs tests/runtime.test.mjs`,
  plus `npm run test:ablation` and `node scripts/ablation-parent-deadline.mjs`.
- Before releasing or changing packaging/exports/assets, run `npm run demo` (all 25 local examples) and
  `npm run test:package` (outside-repo `--ignore-scripts` read-only install check).
- Keep standalone examples under `examples/` self-contained (separate guest files and local fixtures;
  never import internal `src/internal/` modules from examples).

## Domain & Feature Docs

| Document | Scope |
| --- | --- |
| `docs/2026-10-17-runtime-lifecycle-and-host-traps.md` | Active guest teardown, pending-spawn guard, parent deadlines, Wasmer host-trap & JSPI workaround |
| `docs/2026-10-16-bundled-runtime-and-extra-packages.md` | Self-contained chunked WEBC runtime, `extraPkgs` WEBC v3 admission, worker `fetch` block, guest `pnpm` installs |
| `docs/2026-10-16-ci-and-dual-registry-publishing.md` | Cross-OS CI matrix, outside-repo tarball verification, OIDC npm & `npm.sea.com` publishing |
| `docs/2026-10-15-host-mounts-and-private-runtime-storage.md` | Host mount RPC/sync bridge, `/workspace` `storageHost`, `denyWritePaths`, `/.wasmdbox` CA mount, Windows gates |

Fixed-path tooling/contract files (do not move/rename): `docs/ablation.md` (`scripts/verify-package.mjs`), `assets/NOTICE.md`, `assets/runtime-lock.json`, `assets/licenses/*`, `assets/runtime/runtime-*.bin` (`scripts/runtime-assets.mjs`, `scripts/bundle-runtime.mjs`, `scripts/verify-package.mjs`), `patches/wasmer-sdk-0.19.1.integrity.json` (`scripts/vendor-sdk.mjs`, `scripts/verify-package.mjs`), and `examples/local-package/hello.webc` (`scripts/verify-package.mjs`).
