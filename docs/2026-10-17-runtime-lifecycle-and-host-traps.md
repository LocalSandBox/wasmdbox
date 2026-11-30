# Runtime Lifecycle and Host Traps

## Requirement

This document records durable runtime lifecycle, teardown, and WebAssembly trap-handling decisions in `wasmdbox` across releases `0.2.0`–`0.4.1` (`2026-10-13` through `2026-10-17`):

1. **Active guest shutdown (`2026-10-13` `d7c9638`, `87579d3`, `5b01b79`)**: Closing a sandbox while a command is still running (or after a cancellation) must release all Node workers, native host file descriptors, and proxy sockets cleanly without hanging on output pipe EOF or trapping Wasmer's core teardown.
2. **Pending spawn teardown guard (`2026-10-17` `3083f47`)**: Starting `close()` while a guest `spawn()` is still pending must not race cooperative WASIX operations against owner-level worker teardown.
3. **Host termination traps across guest exception handlers & JSPI (`2026-10-17` `3e4236a`, `68be0a7`, `eb69280`)**: Prevent guest `catch_all` handlers from intercepting Wasmer `Trap` objects during exit/cancellation, and preserve rejected Promises when Node runs with `--experimental-wasm-jspi`.
4. **Parent-process command deadlines (`2026-09-29` `08d4de5`)**: Enforce `timeoutMs` from the parent realm so cold-start or wedged guest commands cannot ignore deadlines and succeed late.

## Decision

### 1. Active Guest Teardown and Pending-Spawn Guard

- **Supervisor-owned teardown split**: [`close()`](../src/internal/sandbox-worker.ts#L200-L221) distinguishes idle vs. active/interrupted sandboxes (`active = running.size > 0 || interrupted`).
  - Idle sandboxes run normal `sandbox.close()` followed by `client.close()`.
  - Active or previously interrupted sandboxes call the owner-only `client.terminateOwnedRuntime()` patch ([`patches/wasmer-sdk-shutdown-0.19.1.mjs`](../patches/wasmer-sdk-shutdown-0.19.1.mjs)), which terminates and awaits all owned Node workers before releasing native host mounts, network/cache bridges, and the proxy. The parent then destroys the supervisor worker and its abandoned WASM memory.
  - Injected active-cleanup failures still surface as `SandboxError('CLOSE_FAILED')`.
- **Pending spawn guard**: In [`run()`](../src/internal/sandbox-worker.ts#L133-L143), once `sandbox.command(...).spawn(...)` resolves, the worker checks `if (closing || failed) return` before invoking `record.process.kill()` or emitting `started`, keeping pending spawns out of owner teardown.
- **Stop draining on cancellation**: A killed WASIX process can exit before its stdout/stderr pipes report EOF (observed on Windows). [`run()`](../src/internal/sandbox-worker.ts#L161-L167) races output draining against `record.stopDraining` and skips awaiting pipe EOF once `record.cancelled` is set.

### 2. Parent-Process Command Deadline

- [`Sandbox`](../src/sandbox.ts#L11-L25) enforces `timeoutMs` and `CLEANUP_MS` (2,000 ms cancellation grace period) in the parent realm rather than trusting the guest worker alone.
- If a cancelled command does not stop within the grace period, the parent terminates the entire sandbox and rejects with `SandboxError('SANDBOX_UNRESPONSIVE')` instead of leaving a wedged worker alive.

### 3. Host Termination Traps and JSPI Compatibility

- [`src/internal/wasmer-host-traps.ts`](../src/internal/wasmer-host-traps.ts#L1-L50) and [`patches/wasmer-sdk-traps-0.19.1.mjs`](../patches/wasmer-sdk-traps-0.19.1.mjs#L1-L12) intercept Wasmer `Trap` throws on synchronous WASM-to-JS apply imports (`Function::call` and `TypedFunction::call`).
- `raiseHostTrap(error)` records the original Wasmer `Trap` object on the active synchronous `TrapFrame` and executes a minimal WebAssembly `unreachable` function (`(module (func (export "trap") unreachable))`), which unwinds past guest `catch_all` handlers without being caught.
- `callWithHostTrap()` restores the original Wasmer `Trap` object for Rust's caller. When `--experimental-wasm-jspi` turns an immediate trap into a rejected `Promise`, [`callWithHostTrap`](../src/internal/wasmer-host-traps.ts#L37-L42) chains `result.finally(() => { throw frame.error; })` instead of throwing synchronously (which would abandon the rejected Promise and crash the worker, e.g. during `npm config get cache`).
- Covered by [`tests/host-traps.test.mjs`](../tests/host-traps.test.mjs), [`tests/lifecycle.test.mjs`](../tests/lifecycle.test.mjs), and [`tests/runtime.test.mjs`](../tests/runtime.test.mjs) under both `--no-experimental-wasm-jspi` and `--experimental-wasm-jspi` in CI.

### Trade-offs (Why A over B)

- **Owner-only worker termination barrier vs. upstream `client.close()` on active guests**: Upstream `@wasmer/sdk@0.19.1` can trap or hang when forced guest termination races core teardown; terminating and awaiting owned Node workers first guarantees real host descriptor release and zero leaked workers without exposing a fragile multi-sandbox upstream API.
- **Minimal 1-function WebAssembly `unreachable` bridge vs. rebuilding Wasmer's WASM engine**: Keeps the official npm `@wasmer/sdk@0.19.1` WASM binary byte-identical and hash-verified ([`scripts/verify-package.mjs:43-48`](../scripts/verify-package.mjs#L43-L48)) while still preventing guest `catch_all` from swallowing host exit/cancellation traps.
- **Parent-process timer vs. worker-only timeout**: Verified by [`scripts/ablation-parent-deadline.mjs`](../scripts/ablation-parent-deadline.mjs) — removing the parent timer lets a cold-start `sleep 1` with `timeoutMs: 20` finish with `exitCode: 0` after ~1.16 s instead of timing out.

### `[Workaround]` Upstream `@wasmer/sdk@0.19.1` Limitations

- **`[Workaround]` Wasmer issue #558 (JS `Trap` caught by guest `catch_all`)**: `@wasmer/sdk@0.19.1`'s synchronous JS backend throws `Trap` as an ordinary JS object, which guest exception handlers can catch and re-enter WASIX with during exit/cancellation, risking allocator deadlocks on cold cancellation. Retire [`src/internal/wasmer-host-traps.ts`](../src/internal/wasmer-host-traps.ts) and [`patches/wasmer-sdk-traps-0.19.1.mjs`](../patches/wasmer-sdk-traps-0.19.1.mjs) only after an upstream SDK upgrade passes the unpatched host-trap probe and repeated cancellation/reuse regressions.
- **`[Workaround]` Private patched SDK vendoring**: All 5 patch groups (`mounts`, `network`, `workerFailures`, `shutdown`, `traps`) are applied at build time against SHA-256-verified pristine `@wasmer/sdk@0.19.1` files into `dist/vendor/wasmer-sdk/` ([`scripts/vendor-sdk.mjs`](../scripts/vendor-sdk.mjs#L1-L92)); `node_modules/@wasmer/sdk` is never mutated and consumers need no `postinstall` script. See the fixed-path ablation record in [`docs/ablation.md`](ablation.md).
