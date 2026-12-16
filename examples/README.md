# wasmdbox Standalone Examples

Each example directory contains readable, syntax-highlighted host SDK code (`main.js`) and a separate guest source file (`guest.cjs` or `guest.py`) with its own `fixtures/` when needed.

```bash
npm run images:build -- all
npm run build
npm run demo                           # Run all standalone examples sequentially
node examples/api-authorization/main.js
node examples/tool-packs/main.js
```

## Index

| Example | Behavior |
| --- | --- |
| [file-read](file-read/main.js) | Read a file from a read-only mounted workspace |
| [file-write](file-write/main.js) | Write and read an ephemeral file inside private guest `/tmp` |
| [host-path-denied](host-path-denied/main.js) | Deny direct access to unmounted host paths |
| [work-parent-path-denied](work-parent-path-denied/main.js) | Parent of `/workspace` exposes no unmounted host files |
| [app-parent-path-denied](app-parent-path-denied/main.js) | Parent of `/app` exposes no unmounted host files |
| [symlink-denied](symlink-denied/main.js) | Host escape symlinks are omitted and guest symlink creation is blocked |
| [host-env-hidden](host-env-hidden/main.js) | Host `process.env` variables are not inherited by guest |
| [tcp-loopback-denied](tcp-loopback-denied/main.js) | Disabled networking blocks IPv4 loopback with zero connections |
| [tcp-ipv6-denied](tcp-ipv6-denied/main.js) | Disabled networking blocks IPv6 loopback with zero connections |
| [tcp-public-denied](tcp-public-denied/main.js) | Disabled networking blocks public TCP endpoints |
| [api-authorization](api-authorization/main.js) | Replace an env placeholder with the real `Authorization` credential |
| [api-route-header](api-route-header/main.js) | Replace a secret in a custom API header |
| [docs-no-authorization](docs-no-authorization/main.js) | Other allowed domains receive only the placeholder |
| [docs-route-header](docs-route-header/main.js) | Docs domain replaces its own scoped header secret |
| [domain-denied](domain-denied/main.js) | Deny domains outside `allow` with zero upstream connections |
| [domain-suffix-denied](domain-suffix-denied/main.js) | Attacker domain suffix cannot bypass `allow` |
| [redirect-denied](redirect-denied/main.js) | Reject redirects to disallowed domains with zero connections |
| [host-header-denied](host-header-denied/main.js) | MITM rejects spoofed `Host` headers differing from TLS target |
| [directory-snapshot](directory-snapshot/main.js) | Guest edits to a copied directory leave original fixtures untouched |
| [host-mount-read](host-mount-read/main.js) | Read-only host mount reflects host edits after `bumpRootGeneration()` and blocks writes |
| [host-mount-write](host-mount-write/main.js) | Writable host mount persists edits, renames, truncation, and binary files |
| [secret-substitution](secret-substitution/main.js) | Replace the same placeholder across URL, header, and JSON body |
| [command-errors](command-errors/main.js) | Nonzero result by default, `check: true` `CommandError`, and `MachineError` |
| [streaming](streaming/main.js) | Pipe stdin and stream stdout chunks through `spawn()` |
| [tool-packs](tool-packs/main.js) | Hot-mount independent `.erofs` packs and merge via `overlayTarget` |
| [extra-packages](extra-packages/main.js) | Execute Python 3.13 alongside Node 24 from modular packs |
