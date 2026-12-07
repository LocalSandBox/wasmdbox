# Public API, Mounts, and Network Security

- Keep `SandboxError` and `CommandError` extending `Error` directly (neither extends the other) and enforce command deadlines and cancellation grace periods in the parent realm (`src/sandbox.ts`), never relying solely on the guest worker.
- Keep all secret values and proxy CA private keys inside the host closure (`src/internal/proxy.ts`); redact secret values and host mount paths in worker diagnostics (`src/internal/sandbox-worker.ts`).
- Never write SDK-managed files into `/workspace`. Private CA trust must stay on the Symbol-gated read-only `/.wasmdbox` mount backed by a parent-owned temp directory cleaned up after worker exit.
- Reject host symlinks, multi-hardlink files, special files, path traversal, overlapping mounts, and Windows reserved names/ADS in `src/internal/node-host-filesystem.ts`. Never retry oversized mutating filesystem RPCs (only `readDir` may grow its SharedArrayBuffer up to 32 MiB).
- Enforce fail-closed networking: an unavailable proxy must never fall back to direct connections, MITM must verify SOCKS target / SNI / Host agreement, and `network.ports` intersects host allow/deny rules.
