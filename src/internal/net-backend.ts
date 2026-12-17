import dns from 'node:dns/promises';
import net from 'node:net';
import { Duplex } from 'node:stream';
import type { NetBackend, NetConnection, NetConnectionEvents } from 'unkernel';
import type { CredentialLease, NetworkOptions, SecretRuleConfig } from '../types.js';
import {
  createCredentialLeaseStore,
  GUEST_CA_BUNDLE_FILE,
  GUEST_CA_MOUNT_DIR,
  GUEST_NODE_EXTRA_CA_FILE,
  GUEST_TLS_CA_ENV,
} from './credential-leases.js';
import { createMitmCa, type LeafCert } from './mitm-ca.js';
import { createMitmForwarder, type TargetMeta } from './mitm-forwarder.js';
import {
  createPolicy,
  createPortChecker,
  normalizeHost,
  parseDnsOverrides,
  pinnedLookup,
} from './policy.js';

const MAX_VIRTUAL_ALIASES = 131_070;
const CONNECT_TIMEOUT_MS = 20_000;

export interface NetBackendStats {
  connections: number;
  tunnels: number;
  mitm: number;
  denied: number;
  requests: number;
}

export interface ManagedNetBackend {
  readonly backend: NetBackend;
  readonly caMountDir: string;
  readonly caFiles: Readonly<Record<string, string>>;
  readonly caCertPem: string;
  readonly caBundlePem: string;
  readonly staticEnv: Readonly<Record<string, string>>;
  readonly guestEnv: Readonly<Record<string, string>>;
  readonly stats: NetBackendStats;
  grantCredentials(
    secrets: Readonly<Record<string, SecretRuleConfig>>,
    options?: { ttlMs?: number },
  ): CredentialLease;
  close(): Promise<void>;
}

/**
 * Create an unkernel L4 `NetBackend` that intercepts all guest TCP & DNS traffic,
 * passes non-secret connections through at pure L4, and routes connections matching
 * active secret scopes through a request-level TLS-MITM + HTTP/1.1 streaming `SecretReplacer`.
 * Intentionally omits `udp()` and `ping()` so QUIC/UDP fails closed and falls back to TCP.
 */
export async function createManagedNetBackend(
  options: NetworkOptions = {},
  onFatal?: (error: Error) => void,
): Promise<ManagedNetBackend> {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('NetworkOptions must be an object');
  }
  const access = createPolicy(options);
  const checkPort = createPortChecker(options.ports);
  const overrides = parseDnsOverrides(options.dns);
  const ca = await createMitmCa(options.caCerts);
  const leases = createCredentialLeaseStore(options.secrets);

  const openSockets = new Set<net.Socket>();
  const activeBridges = new Set<() => void>();
  const stats: NetBackendStats = { connections: 0, tunnels: 0, mitm: 0, denied: 0, requests: 0 };

  const hostToAlias = new Map<string, string>();
  const aliasToHost = new Map<string, string>();

  let closing = false;
  let fatalReported = false;

  function reportFatal(error: Error): void {
    if (closing || fatalReported) return;
    fatalReported = true;
    void close().catch(() => {});
    try { onFatal?.(error); } catch { /* ignore */ }
  }

  function trackSocket<T extends net.Socket>(socket: T): T {
    if (closing) {
      socket.destroy();
      return socket;
    }
    openSockets.add(socket);
    socket.on('error', () => {});
    socket.once('close', () => openSockets.delete(socket));
    return socket;
  }

  const mitm = createMitmForwarder({
    isClosing: () => closing,
    checkPort,
    upstreamCAs: ca.upstreamCAs,
    leases,
    stats,
    trackSocket,
    reportFatal,
  });

  function allocateAlias(host: string): string {
    const existing = hostToAlias.get(host);
    if (existing) return existing;
    const id = hostToAlias.size + 1;
    if (id > MAX_VIRTUAL_ALIASES) {
      throw Object.assign(new Error('Virtual DNS alias capacity exhausted'), { code: 'ENOTFOUND' });
    }
    const v4 = `198.${18 + (id >>> 16)}.${(id >>> 8) & 255}.${id & 255}`;
    hostToAlias.set(host, v4);
    aliasToHost.set(v4, host);
    return v4;
  }

  const backend: NetBackend = {
    async lookup(inputName: string): Promise<string[]> {
      if (closing) throw Object.assign(new Error('Network closed'), { code: 'ENOTFOUND' });
      let host: string;
      try {
        host = normalizeHost(inputName);
      } catch {
        throw Object.assign(new Error('Invalid hostname'), { code: 'ENOTFOUND' });
      }
      if (net.isIP(host) === 4) {
        try {
          access.checkHost(host);
        } catch (err) {
          stats.denied++;
          throw err;
        }
        return [host];
      }
      if (net.isIP(host) === 6) {
        throw Object.assign(new Error('IPv6 literals are not supported in guest'), { code: 'ENOTFOUND' });
      }
      try {
        access.checkDomainBeforeDns(host);
      } catch {
        stats.denied++;
        throw Object.assign(new Error('DNS blocked by policy'), { code: 'ENOTFOUND' });
      }
      return [allocateAlias(host)];
    },

    connect({ host: rawAddr, port }, ev: NetConnectionEvents): NetConnection {
      stats.connections++;
      let destroyed = false;
      let closedReported = false;
      let connected = false;
      let pausedToGuest = false;
      let pendingGuestWrite: Uint8Array[] = [];
      let pendingGuestEnd = false;
      let bufferedBytes = 0;

      let connectingSocket: net.Socket | undefined;
      let upstreamSocket: net.Socket | undefined;
      let mitmDuplex: Duplex | undefined;
      const mitmWriteCallbacks: Array<() => void> = [];

      const reportClose = (err: Error | null) => {
        if (closedReported) return;
        closedReported = true;
        destroyed = true;
        activeBridges.delete(drop);
        ev.onClose(err);
      };

      const drop = () => {
        if (destroyed) return;
        destroyed = true;
        activeBridges.delete(drop);
        pendingGuestWrite = [];
        bufferedBytes = 0;
        connectingSocket?.destroy();
        connectingSocket = undefined;
        upstreamSocket?.destroy();
        upstreamSocket = undefined;
        mitmDuplex?.destroy();
        mitmDuplex = undefined;
        for (const cb of mitmWriteCallbacks.splice(0)) cb();
      };
      activeBridges.add(drop);

      const flushPendingTo = (writeChunk: (chunk: Uint8Array) => void, endSink: () => void) => {
        for (const chunk of pendingGuestWrite.splice(0)) {
          bufferedBytes -= chunk.byteLength;
          writeChunk(chunk);
        }
        if (pendingGuestEnd) endSink();
        ev.onDrain();
      };

      const attachMitm = (target: TargetMeta, leaf: LeafCert) => {
        stats.mitm++;
        const duplex = new Duplex({
          allowHalfOpen: true,
          read() {
            if (!destroyed && connected) ev.onDrain();
          },
          write(chunk: Buffer, _enc, callback) {
            if (destroyed) {
              callback(new Error('Guest connection destroyed'));
              return;
            }
            ev.onData(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength));
            if (pausedToGuest) {
              mitmWriteCallbacks.push(() => callback());
            } else {
              callback();
            }
          },
          final(callback) {
            if (!destroyed) ev.onEnd();
            callback();
          },
          destroy(err, callback) {
            reportClose(err ?? null);
            callback(err);
          },
        });
        mitmDuplex = duplex;
        connected = true;
        // Signal TCP connect BEFORE TLS handshake so guest sends ClientHello without deadlocking.
        ev.onConnect();
        mitm.terminate(duplex, target, leaf);
        flushPendingTo(
          chunk => duplex.push(chunk),
          () => duplex.push(null),
        );
      };

      const attachTunnel = (target: TargetMeta) => {
        const upstream = trackSocket(
          net.createConnection({
            host: target.host,
            port: target.port,
            lookup: pinnedLookup(target.addresses),
            autoSelectFamily: true,
            allowHalfOpen: true,
            noDelay: true,
          }),
        );
        connectingSocket = upstream;
        const timer = setTimeout(
          () => upstream.destroy(new Error('Upstream TCP connect timeout')),
          CONNECT_TIMEOUT_MS,
        );
        upstream.on('connect', () => {
          clearTimeout(timer);
          connectingSocket = undefined;
          if (destroyed) {
            upstream.destroy();
            return;
          }
          stats.tunnels++;
          upstreamSocket = upstream;
          connected = true;
          if (pausedToGuest) upstream.pause();
          ev.onConnect();
          flushPendingTo(
            chunk => upstream.write(chunk),
            () => upstream.end(),
          );
        });
        upstream.on('data', (chunk: Buffer) => {
          if (!destroyed) ev.onData(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength));
        });
        upstream.on('end', () => {
          if (!destroyed) ev.onEnd();
        });
        upstream.on('drain', () => {
          if (!destroyed) ev.onDrain();
        });
        upstream.on('close', () => {
          clearTimeout(timer);
          reportClose(upstream.errored ?? null);
        });
      };

      void (async () => {
        try {
          if (closing || destroyed) {
            reportClose(new Error('Network closed'));
            return;
          }
          const addr = normalizeHost(rawAddr);
          const mappedHost = aliasToHost.get(addr);
          if (!mappedHost && /^198\.(18|19)\./.test(addr)) {
            throw Object.assign(new Error('Unknown virtual DNS alias'), { code: 'EPERM' });
          }
          const targetHost = mappedHost ?? addr;
          checkPort(port);
          access.checkDomainBeforeDns(targetHost);

          const overrideIps = net.isIP(targetHost) === 0 ? overrides.get(targetHost) : undefined;
          const resolved =
            net.isIP(targetHost) !== 0
              ? [{ address: targetHost }]
              : overrideIps ?? (await dns.lookup(targetHost, { all: true }));
          const addresses = access.select(targetHost, resolved, { isDnsOverride: overrideIps !== undefined });
          if (closing || destroyed) {
            reportClose(null);
            return;
          }

          const target: TargetMeta = { host: targetHost, port, addresses };
          if (leases.activeReplacementsFor(targetHost, port).length > 0) {
            const leaf = await ca.leafFor(targetHost);
            if (closing || destroyed) {
              reportClose(null);
              return;
            }
            attachMitm(target, leaf);
          } else {
            attachTunnel(target);
          }
        } catch (error) {
          stats.denied++;
          reportClose(error instanceof Error ? error : new Error(String(error)));
        }
      })();

      return {
        write(data: Uint8Array) {
          if (destroyed) return;
          const copy = Buffer.from(data);
          if (upstreamSocket) {
            upstreamSocket.write(copy);
            return;
          }
          if (mitmDuplex) {
            mitmDuplex.push(copy);
            return;
          }
          pendingGuestWrite.push(copy);
          bufferedBytes += copy.byteLength;
        },
        end() {
          if (destroyed) return;
          if (upstreamSocket) {
            upstreamSocket.end();
            return;
          }
          if (mitmDuplex) {
            mitmDuplex.push(null);
            return;
          }
          pendingGuestEnd = true;
        },
        destroy() {
          drop();
        },
        pause() {
          pausedToGuest = true;
          upstreamSocket?.pause();
        },
        resume() {
          pausedToGuest = false;
          upstreamSocket?.resume();
          for (const cb of mitmWriteCallbacks.splice(0)) cb();
        },
        get buffered() {
          if (upstreamSocket) return upstreamSocket.writableLength;
          if (mitmDuplex) return mitmDuplex.readableLength;
          return bufferedBytes;
        },
      };
    },

    close() {
      void close();
    },
  };

  async function close(): Promise<void> {
    if (closing) return;
    closing = true;
    leases.close();
    for (const drop of [...activeBridges]) drop();
    activeBridges.clear();
    for (const socket of [...openSockets]) socket.destroy();
    openSockets.clear();
    ca.close();
  }

  return {
    backend,
    caMountDir: GUEST_CA_MOUNT_DIR,
    caFiles: Object.freeze({
      [GUEST_CA_BUNDLE_FILE]: ca.caBundlePem,
      [GUEST_NODE_EXTRA_CA_FILE]: ca.caCertPem,
    }),
    caCertPem: ca.caCertPem,
    caBundlePem: ca.caBundlePem,
    staticEnv: leases.staticEnv,
    guestEnv: Object.freeze({ ...leases.staticEnv, ...GUEST_TLS_CA_ENV }),
    stats,
    grantCredentials: leases.grantCredentials,
    close,
  };
}
