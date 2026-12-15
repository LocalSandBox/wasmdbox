import net from 'node:net';
import dns from 'node:dns/promises';
import tls from 'node:tls';
import http, { type IncomingHttpHeaders } from 'node:http';
import https from 'node:https';
import { Duplex } from 'node:stream';
import { randomBytes, randomUUID } from 'node:crypto';
import * as x509 from '@peculiar/x509';
import type { NetBackend, NetConnection, NetConnectionEvents } from 'unkernel';
import type { CredentialLease, NetworkOptions, SecretRuleConfig } from '../types.js';
import { createPolicy, normalizeHost, compileDomainPattern, type ResolvedAddress } from './policy.js';
import { SecretReplacer, replaceSecrets, type SecretReplacement } from './secret-replacer.js';

interface ActiveSecretEntry extends SecretReplacement {
  readonly leaseId: string;
  readonly expiresAt?: number;
  matches(host: string, port: number): boolean;
}

interface TargetMeta {
  readonly host: string;
  readonly port: number;
  readonly addresses: ResolvedAddress[];
}

type TargetSocket = tls.TLSSocket & { proxyTarget?: TargetMeta };
type LeafCert = { key: string; cert: string; expiresAt: number };

const MAX_LEAF_CERTIFICATES = 128;
const MAX_VIRTUAL_ALIASES = 131_070;
const ROOT_CA_LIFETIME_MS = 90 * 24 * 60 * 60 * 1000;
const LEAF_CERT_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;
const LEAF_CERT_RENEW_MARGIN_MS = 24 * 60 * 60 * 1000;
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
  readonly caCertPem: string;
  readonly caBundlePem: string;
  readonly staticEnv: Readonly<Record<string, string>>;
  readonly stats: NetBackendStats;
  grantCredentials(
    secrets: Readonly<Record<string, SecretRuleConfig>>,
    options?: { ttlMs?: number },
  ): CredentialLease;
  close(): Promise<void>;
}

/**
 * Create an unkernel L4 NetBackend that intercepts all guest TCP & DNS traffic,
 * passes non-secret connections through at pure L4, and routes connections matching
 * active secret scopes through a request-level TLS-MITM + HTTP/1.1 streaming SecretReplacer.
 * Intentionally omits udp() and ping() so QUIC/UDP fails closed and falls back to TCP.
 */
export async function createManagedNetBackend(
  options: NetworkOptions = {},
  onFatal?: (error: Error) => void,
): Promise<ManagedNetBackend> {
  const access = createPolicy(options);
  if (options.ports !== undefined && (!Array.isArray(options.ports) || !Array.from(options.ports).every(validPort))) {
    throw new TypeError('Allowed ports must be integers from 1 to 65535');
  }
  const allowedPorts = options.ports === undefined ? undefined : new Set(options.ports);
  const checkPort = (port: number) => {
    if (!validPort(port) || (allowedPorts !== undefined && !allowedPorts.has(port))) {
      throw Object.assign(new Error('Proxy policy denied target port'), { code: 'EPERM' });
    }
  };

  const overrides = new Map<string, ResolvedAddress[]>();
  for (const [input, values] of Object.entries(options.dns ?? {})) {
    const host = normalizeHost(input);
    if (!Array.isArray(values) || !values.length || values.some(value => !net.isIP(value))) {
      throw new TypeError('DNS overrides require nonempty arrays of IP addresses');
    }
    if (overrides.has(host)) throw new TypeError('Duplicate normalized DNS override');
    overrides.set(host, values.map(address => ({ address: normalizeHost(address), family: net.isIP(address) as 4 | 6 })));
  }

  if (options.caCerts?.some(cert => typeof cert !== 'string')) {
    throw new TypeError('CA certificates must be strings');
  }

  // Upstream verification uses system + caller CAs ONLY — never our ephemeral MITM CA.
  const upstreamCAs = [
    ...new Set([
      ...tls.getCACertificates('default'),
      ...tls.getCACertificates('system'),
      ...(options.caCerts ?? []),
    ]),
  ];

  // Always mint a 90-day ephemeral in-memory ECDSA P-256 root CA with RFC 5280 SKI/AKI
  // (required by OpenSSL 3.x / Python 3.13 VERIFY_X509_STRICT).
  const webCrypto = globalThis.crypto;
  const subtle = webCrypto.subtle;
  const keyAlg = { name: 'ECDSA', namedCurve: 'P-256' } as const;
  const signAlg = { name: 'ECDSA', hash: 'SHA-256' } as const;
  const caKeys = await subtle.generateKey(keyAlg, true, ['sign', 'verify']);
  const caNotBefore = new Date(Date.now() - 60_000);
  const caExpiresAt = Date.now() + ROOT_CA_LIFETIME_MS;
  const caSki = await x509.SubjectKeyIdentifierExtension.create(caKeys.publicKey, false, webCrypto);
  const caAki = await x509.AuthorityKeyIdentifierExtension.create(caKeys.publicKey, false, webCrypto);
  const caCertObj = await x509.X509CertificateGenerator.createSelfSigned(
    {
      serialNumber: `01${randomBytes(8).toString('hex')}`,
      name: 'CN=wasmdbox resident secrets CA',
      notBefore: caNotBefore,
      notAfter: new Date(caExpiresAt),
      keys: caKeys,
      signingAlgorithm: signAlg,
      extensions: [
        new x509.BasicConstraintsExtension(true, 0, true),
        new x509.KeyUsagesExtension(x509.KeyUsageFlags.keyCertSign | x509.KeyUsageFlags.cRLSign, true),
        caSki,
        caAki,
      ],
    },
    webCrypto,
  );
  const caCertPem = caCertObj.toString('pem');

  const caBundlePem = [...upstreamCAs, caCertPem].join('\n') + '\n';
  const nodeExtraCaPem = [...(options.caCerts ?? []), caCertPem].join('\n') + '\n';

  // Active secret entries keyed by leaseId -> entries.
  const activeLeases = new Map<string, { entries: ActiveSecretEntry[]; streams: Set<() => void>; timer?: ReturnType<typeof setTimeout>; revoked: boolean }>();
  const leaves = new Map<string, { promise: Promise<LeafCert>; ready: boolean }>();
  const openSockets = new Set<net.Socket>();
  const activeBridges = new Set<() => void>();
  const stats: NetBackendStats = { connections: 0, tunnels: 0, mitm: 0, denied: 0, requests: 0 };

  // Synchronous per-VM 198.18.0.0/15 alias table (never reused during VM lifetime).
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

  function activeReplacementsFor(host: string, port: number): ActiveSecretEntry[] {
    const now = Date.now();
    const out: ActiveSecretEntry[] = [];
    for (const lease of activeLeases.values()) {
      if (lease.revoked) continue;
      for (const entry of lease.entries) {
        if (entry.expiresAt !== undefined && now >= entry.expiresAt) continue;
        if (entry.matches(host, port)) out.push(entry);
      }
    }
    return out;
  }

  function grantCredentials(
    secrets: Readonly<Record<string, SecretRuleConfig>>,
    grantOptions?: { ttlMs?: number },
  ): CredentialLease {
    if (closing) throw new Error('Managed network backend is closed');
    if (grantOptions?.ttlMs !== undefined && (!Number.isSafeInteger(grantOptions.ttlMs) || grantOptions.ttlMs <= 0)) {
      throw new TypeError('Credential lease ttlMs must be a positive safe integer');
    }
    const leaseId = randomUUID();
    const expiresAt = grantOptions?.ttlMs !== undefined ? Date.now() + grantOptions.ttlMs : undefined;
    const env: Record<string, string> = Object.create(null) as Record<string, string>;
    const entries: ActiveSecretEntry[] = Object.entries(secrets).map(([name, secret]) => {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
        throw new TypeError(`Invalid secret environment variable name: ${name}`);
      }
      if (
        name === 'NODE_OPTIONS' ||
        name === 'NODE_EXTRA_CA_CERTS' ||
        name === 'SSL_CERT_FILE' ||
        name === 'REQUESTS_CA_BUNDLE' ||
        name === 'CURL_CA_BUNDLE' ||
        name === 'GIT_SSL_CAINFO'
      ) {
        throw new TypeError(`Secret name cannot replace managed TLS environment variable: ${name}`);
      }
      if (!secret || typeof secret.value !== 'string' || !Array.isArray(secret.hosts) || !secret.hosts.length) {
        throw new TypeError(`Secret ${name} requires a string value and nonempty hosts`);
      }
      const hosts = secret.hosts.map(compileDomainPattern);
      const ports = [...(secret.ports ?? [443])];
      if (!ports.every(validPort)) throw new TypeError(`Secret ${name} ports must be 1..65535`);
      const token = `sandbox-${randomBytes(60).toString('hex')}`;
      env[name] = token;
      return {
        leaseId,
        token: Buffer.from(token),
        value: Buffer.from(secret.value),
        expiresAt,
        matches: (host, port) => ports.includes(port) && hosts.some(fn => fn(host)),
      };
    });

    const record: { entries: ActiveSecretEntry[]; streams: Set<() => void>; timer?: ReturnType<typeof setTimeout>; revoked: boolean } = {
      entries,
      streams: new Set<() => void>(),
      revoked: false,
    };
    activeLeases.set(leaseId, record);

    const revoke = () => {
      if (record.revoked) return;
      record.revoked = true;
      if (record.timer) {
        clearTimeout(record.timer);
        record.timer = undefined;
      }
      activeLeases.delete(leaseId);
      for (const abort of [...record.streams]) {
        try { abort(); } catch { /* ignore */ }
      }
      record.streams.clear();
    };

    if (grantOptions?.ttlMs !== undefined) {
      record.timer = setTimeout(revoke, grantOptions.ttlMs);
      record.timer.unref?.();
    }

    return {
      leaseId,
      env: Object.freeze(env),
      get revoked() {
        return record.revoked;
      },
      revoke,
    };
  }

  const staticLease = options.secrets && Object.keys(options.secrets).length
    ? grantCredentials(options.secrets)
    : undefined;

  async function leafFor(host: string): Promise<LeafCert> {
    if (closing) throw new Error('Secrets proxy is closed');
    const cached = leaves.get(host);
    if (cached) {
      const resolved = await cached.promise;
      if (resolved.expiresAt - Date.now() > LEAF_CERT_RENEW_MARGIN_MS) {
        leaves.delete(host);
        leaves.set(host, cached);
        return resolved;
      }
      leaves.delete(host);
    }
    if (leaves.size >= MAX_LEAF_CERTIFICATES) {
      const evict = [...leaves].find(([, entry]) => entry.ready)?.[0];
      if (evict === undefined) throw new Error('Certificate cache is busy');
      leaves.delete(evict);
    }
    const expiresAt = Math.min(Date.now() + LEAF_CERT_LIFETIME_MS, caExpiresAt - 60_000);
    const entry = { promise: Promise.resolve({ key: '', cert: '', expiresAt: 0 }), ready: false };
    entry.promise = (async () => {
      const leafKeys = await subtle.generateKey(keyAlg, true, ['sign', 'verify']);
      const leafSki = await x509.SubjectKeyIdentifierExtension.create(leafKeys.publicKey, false, webCrypto);
      const leafCertObj = await x509.X509CertificateGenerator.create(
        {
          serialNumber: `01${randomBytes(8).toString('hex')}`,
          subject: `CN=${host}`,
          issuer: caCertObj.subject,
          notBefore: new Date(Date.now() - 60_000),
          notAfter: new Date(expiresAt),
          publicKey: leafKeys.publicKey,
          signingKey: caKeys.privateKey,
          signingAlgorithm: signAlg,
          extensions: [
            new x509.BasicConstraintsExtension(false, undefined, true),
            new x509.KeyUsagesExtension(x509.KeyUsageFlags.digitalSignature, true),
            new x509.ExtendedKeyUsageExtension([x509.ExtendedKeyUsage.serverAuth]),
            new x509.SubjectAlternativeNameExtension([{ type: 'dns', value: host }]),
            leafSki,
            caAki,
          ],
        },
        webCrypto,
      );
      const pkcs8 = Buffer.from(await subtle.exportKey('pkcs8', leafKeys.privateKey)).toString('base64');
      const keyPem = `-----BEGIN PRIVATE KEY-----\n${pkcs8.match(/.{1,64}/g)?.join('\n') ?? pkcs8}\n-----END PRIVATE KEY-----\n`;
      entry.ready = true;
      return { key: keyPem, cert: leafCertObj.toString('pem'), expiresAt };
    })().catch(error => {
      if (leaves.get(host) === entry) leaves.delete(host);
      throw error;
    });
    leaves.set(host, entry);
    return entry.promise;
  }

  const httpServer = http.createServer({ maxHeaderSize: 16 * 1024 }, forward);
  httpServer.requestTimeout = 60_000;
  httpServer.headersTimeout = 15_000;
  httpServer.on('clientError', (_error, socket) => socket.destroy());
  httpServer.on('connect', (_request, socket) => socket.destroy());
  httpServer.on('upgrade', (_request, socket) => socket.destroy());
  httpServer.on('error', reportFatal);

  function forward(request: http.IncomingMessage, response: http.ServerResponse): void {
    const target = (request.socket as TargetSocket).proxyTarget;
    const fail = (status: number) => {
      if (response.destroyed) return;
      if (response.headersSent) {
        response.destroy();
        return;
      }
      response.writeHead(status, { connection: 'close' });
      response.end();
    };
    try {
      const hostCount = request.rawHeaders.filter(
        (_value, index) => index % 2 === 0 && request.rawHeaders[index]!.toLowerCase() === 'host',
      ).length;
      if (
        closing ||
        !target ||
        hostCount !== 1 ||
        !validAuthority(request.headers.host, target) ||
        !request.url?.startsWith('/') ||
        request.url.startsWith('//')
      ) {
        stats.denied++;
        fail(403);
        return;
      }
      checkPort(target.port);

      // Request-level live lookup of active secret leases!
      const currentReplacements = activeReplacementsFor(target.host, target.port);
      const touchedLeases = new Set<string>();
      const onMatch = (leaseId: string | undefined) => {
        if (leaseId) touchedLeases.add(leaseId);
      };

      const headers = stripHopHeaders(request.headers);
      for (const [name, value] of Object.entries(headers)) {
        if (IMMUTABLE_HEADERS.has(name) || value === undefined) continue;
        const replace = (text: string) =>
          replaceSecrets(Buffer.from(text, 'latin1'), currentReplacements, onMatch).toString('latin1');
        headers[name] = Array.isArray(value) ? value.map(replace) : replace(value);
      }
      headers.host = `${target.host}${target.port === 443 ? '' : `:${target.port}`}`;

      const compressed =
        request.headers['content-encoding'] !== undefined &&
        request.headers['content-encoding'].trim().toLowerCase() !== 'identity';
      const chunked = request.headers['transfer-encoding'] !== undefined;
      const hasBody = chunked || Number(request.headers['content-length'] ?? 0) > 0;
      const replaceBody = hasBody && !compressed;
      if (replaceBody) delete headers['content-length'];
      if (chunked || replaceBody) headers['transfer-encoding'] = 'chunked';

      const upstreamOptions: https.RequestOptions & { autoSelectFamily: boolean; ALPNProtocols: string[] } = {
        hostname: target.host,
        port: target.port,
        servername: target.host,
        lookup: pinnedLookup(target.addresses),
        autoSelectFamily: true,
        ca: upstreamCAs,
        rejectUnauthorized: true,
        ALPNProtocols: ['http/1.1'],
        agent: false,
        method: request.method,
        path: replaceSecrets(Buffer.from(request.url, 'latin1'), currentReplacements, onMatch).toString('latin1'),
        headers,
      };

      const upstream = https.request(upstreamOptions, incoming => {
        response.writeHead(incoming.statusCode ?? 502, stripHopHeaders(incoming.headers));
        incoming.on('error', () => response.destroy());
        incoming.on('aborted', () => response.destroy());
        incoming.pipe(response);
      });
      stats.requests++;
      upstream.on('socket', trackSocket);
      upstream.setTimeout(60_000, () => upstream.destroy(new Error('Upstream timeout')));
      upstream.on('error', () => fail(502));
      upstream.on('upgrade', (_incoming, upgraded) => {
        upgraded.destroy();
        fail(502);
      });

      const abortStream = () => {
        upstream.destroy(new Error('Credential lease revoked'));
        if (!response.destroyed) response.destroy();
      };
      const registerLeaseAbort = (leaseId: string | undefined) => {
        if (!leaseId) return;
        const lease = activeLeases.get(leaseId);
        if (!lease || lease.revoked) {
          abortStream();
          return;
        }
        lease.streams.add(abortStream);
      };
      for (const leaseId of touchedLeases) registerLeaseAbort(leaseId);

      const cleanupLeaseAborts = () => {
        for (const lease of activeLeases.values()) lease.streams.delete(abortStream);
      };
      upstream.once('close', cleanupLeaseAborts);
      response.once('close', () => {
        cleanupLeaseAborts();
        upstream.destroy();
      });
      request.on('aborted', () => upstream.destroy());
      request.on('error', () => upstream.destroy());

      if (replaceBody) {
        const replacement = new SecretReplacer(
          () => activeReplacementsFor(target.host, target.port),
          registerLeaseAbort,
        );
        replacement.on('error', () => {
          upstream.destroy();
          fail(502);
        });
        request.pipe(replacement).pipe(upstream);
      } else {
        request.pipe(upstream);
      }
    } catch {
      stats.denied++;
      fail(403);
    }
  }

  function terminateTlsOnDuplex(stream: Duplex, target: TargetMeta, leaf: LeafCert): void {
    const context = tls.createSecureContext({ key: leaf.key, cert: leaf.cert });
    const tlsServer = tls.createServer(
      {
        key: leaf.key,
        cert: leaf.cert,
        ALPNProtocols: ['http/1.1'],
        handshakeTimeout: 10_000,
        SNICallback(name, callback) {
          try {
            if (normalizeHost(name) !== target.host) throw new Error('SNI does not match target');
            callback(null, context);
          } catch (error) {
            callback(error as Error);
          }
        },
      },
      secured => {
        trackSocket(secured);
        secured.setTimeout(60_000, () => secured.destroy());
        if (
          !secured.servername ||
          normalizeHost(secured.servername) !== target.host ||
          (secured.alpnProtocol && secured.alpnProtocol !== 'http/1.1')
        ) {
          secured.destroy();
          return;
        }
        (secured as TargetSocket).proxyTarget = target;
        httpServer.emit('connection', secured);
      },
    );
    tlsServer.on('tlsClientError', (_error, secured) => secured.destroy());
    tlsServer.on('error', reportFatal);
    tlsServer.emit('connection', stream as unknown as net.Socket);
  }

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
      // Pre-check domain policy BEFORE calling host DNS (prevents DNS exfiltration).
      try {
        access.checkDomainBeforeDns(host);
      } catch {
        stats.denied++;
        throw Object.assign(new Error('DNS blocked by policy'), { code: 'ENOTFOUND' });
      }
      // Allocate virtual alias synchronously (no await between check and insert).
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

      // Underlying sink once connected: either raw upstream net.Socket or MITM Duplex bridge.
      let upstreamSocket: net.Socket | undefined;
      let mitmDuplex: Duplex | undefined;
      let mitmWriteCallbacks: Array<() => void> = [];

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
        if (upstreamSocket) {
          upstreamSocket.destroy();
          upstreamSocket = undefined;
        }
        if (mitmDuplex) {
          mitmDuplex.destroy();
          mitmDuplex = undefined;
        }
        for (const cb of mitmWriteCallbacks.splice(0)) cb();
      };
      activeBridges.add(drop);

      const connection: NetConnection = {
        write(data: Uint8Array) {
          if (destroyed) return;
          const copy = Buffer.from(data);
          if (upstreamSocket) {
            upstreamSocket.write(copy);
            return;
          }
          if (mitmDuplex) {
            if (!mitmDuplex.push(copy)) {
              // Readable buffer above highWaterMark; buffered reflects readableLength.
            }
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

          const hasMatchingSecrets = activeReplacementsFor(targetHost, port).length > 0;
          if (hasMatchingSecrets) {
            const leaf = await leafFor(targetHost);
            if (closing || destroyed) {
              reportClose(null);
              return;
            }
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
                const bytes = new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
                ev.onData(bytes);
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
            terminateTlsOnDuplex(duplex, { host: targetHost, port, addresses }, leaf);
            for (const chunk of pendingGuestWrite.splice(0)) {
              bufferedBytes -= chunk.byteLength;
              duplex.push(chunk);
            }
            if (pendingGuestEnd) duplex.push(null);
            ev.onDrain();
          } else {
            const upstream = trackSocket(
              net.createConnection({
                host: targetHost,
                port,
                lookup: pinnedLookup(addresses),
                autoSelectFamily: true,
                allowHalfOpen: true,
                noDelay: true,
              }),
            );
            const timer = setTimeout(
              () => upstream.destroy(new Error('Upstream TCP connect timeout')),
              CONNECT_TIMEOUT_MS,
            );
            upstream.on('connect', () => {
              clearTimeout(timer);
              if (destroyed) {
                upstream.destroy();
                return;
              }
              stats.tunnels++;
              upstreamSocket = upstream;
              connected = true;
              if (pausedToGuest) upstream.pause();
              ev.onConnect();
              for (const chunk of pendingGuestWrite.splice(0)) {
                bufferedBytes -= chunk.byteLength;
                upstream.write(chunk);
              }
              if (pendingGuestEnd) upstream.end();
              ev.onDrain();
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
          }
        } catch (error) {
          stats.denied++;
          reportClose(error instanceof Error ? error : new Error(String(error)));
        }
      })();

      return connection;
    },

    close() {
      void close();
    },
  };

  async function close(): Promise<void> {
    if (closing) return;
    closing = true;
    for (const lease of [...activeLeases.values()]) {
      lease.revoked = true;
      if (lease.timer) {
        clearTimeout(lease.timer);
        lease.timer = undefined;
      }
      for (const abort of [...lease.streams]) {
        try { abort(); } catch { /* ignore */ }
      }
      lease.streams.clear();
    }
    activeLeases.clear();
    for (const drop of [...activeBridges]) drop();
    activeBridges.clear();
    for (const socket of [...openSockets]) socket.destroy();
    openSockets.clear();
    leaves.clear();
  }

  return {
    backend,
    caCertPem: nodeExtraCaPem,
    caBundlePem,
    staticEnv: staticLease ? staticLease.env : Object.freeze({}),
    stats,
    grantCredentials,
    close,
  };
}

const HOP_HEADERS = new Set([
  'connection', 'proxy-connection', 'keep-alive', 'transfer-encoding', 'te',
  'trailer', 'upgrade', 'proxy-authorization', 'proxy-authenticate',
]);

const IMMUTABLE_HEADERS = new Set([
  ...HOP_HEADERS, 'host', 'content-length', 'content-encoding', 'content-type',
  'accept-encoding', 'expect', 'range', 'content-range', 'if-range',
]);

function stripHopHeaders(input: IncomingHttpHeaders): IncomingHttpHeaders {
  const excluded = new Set([
    ...HOP_HEADERS,
    ...(input.connection ?? '').toLowerCase().split(',').map(v => v.trim()),
  ]);
  return Object.fromEntries(Object.entries(input).filter(([name]) => !excluded.has(name)));
}

function validAuthority(value: string | undefined, target: TargetMeta): boolean {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9.-]+(?::\d+)?$/.test(value)) return false;
  const [host, port] = value.split(':');
  return normalizeHost(host) === target.host && Number(port ?? 443) === target.port;
}

function pinnedLookup(addresses: readonly ResolvedAddress[]): NonNullable<net.TcpNetConnectOpts['lookup']> {
  return ((_host: string, options: { family?: number; all?: boolean }, callback: (...args: any[]) => void) => {
    const candidates = options.family ? addresses.filter(item => item.family === options.family) : addresses;
    if (!candidates.length) {
      callback(new Error('No allowed address for this family'));
      return;
    }
    if (options.all) callback(null, candidates);
    else callback(null, candidates[0]!.address, candidates[0]!.family);
  }) as NonNullable<net.TcpNetConnectOpts['lookup']>;
}

function validPort(port: number): boolean {
  return Number.isInteger(port) && port > 0 && port <= 65535;
}
