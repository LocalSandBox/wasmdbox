# wasmdbox Agent Guide

`wasmdbox` is an ESM TypeScript library providing managed offline Wasmer sandboxes for Node.js with explicit files, host mounts, and scoped network secrets.

## Toolchain

- Keep `wasmdbox` strictly ESM TypeScript on **Node.js 24+** (`.nvmrc` pins `24.15.0`; avoid `24.14.1` `exnref` WASM bugs).
- Always run `npm run build` before tests or examples that consume `dist/`.

## Verification

- Run `npm run runtime:verify`, `npm run typecheck`, and targeted `node --test --test-concurrency=1` suites on every change; read [Verification and packaging](docs/agent-guides/verification-and-packaging.md) for JSPI/ablation/release checks.

## Progressive-Disclosure Guides

Before changing files, you must read every guide whose row matches the task.

| Must read when working on | Guide |
| --- | --- |
| Any substantive change (pre-task domain context & mandatory post-task 5-part decision check: Problem, Decision, Why in One Line, Payoff & Cost, Timeline Example), dated decisions, provenance, or supersession | [Documentation governance](docs/agent-guides/documentation-governance.md) |
| Runtime assets, Wasmer SDK build-time patching, offline startup, WEBC v3 admission, or dependency bumps | [Runtime and patching](docs/agent-guides/runtime-and-patching.md) |
| Public errors, deadlines, secret/CA isolation, host mounts, filesystem RPCs, or fail-closed networking | [API, mounts, and security](docs/agent-guides/api-mounts-and-security.md) |
| Build/test commands, JSPI/ablation suites, examples, packaging, or fixed-path files | [Verification and packaging](docs/agent-guides/verification-and-packaging.md) |

Before changing an existing domain or integration, check the [dated decision index](docs/index.md) (newest first) and read relevant dated docs alongside live code.
