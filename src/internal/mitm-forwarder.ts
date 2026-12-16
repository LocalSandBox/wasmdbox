import http, { type IncomingHttpHeaders } from 'node:http';
import https from 'node:https';
import type net from 'node:net';
import type { Duplex } from 'node:stream';
import tls from 'node:tls';
import type { CredentialLeaseStore } from './credential-leases.js';
import type { LeafCert } from './mitm-ca.js';
import { normalizeHost, pinnedLookup, type ResolvedAddress } from './policy.js';
import { SecretReplacer, replaceSecrets } from './secret-replacer.js';

export interface TargetMeta {
  readonly host: string;
  readonly port: number;
  readonly addresses: ResolvedAddress[];
}

type TargetSocket = tls.TLSSocket & { proxyTarget?: TargetMeta };

export interface MitmForwarder {
  terminate(stream: Duplex, target: TargetMeta, leaf: LeafCert): void;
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

/**
 * Terminates guest TLS connections matching scoped secrets, enforces SNI + HTTP `Host` authority
 * agreement, and forwards HTTP/1.1 requests with streaming placeholder substitution and live lease revocation.
 */
export function createMitmForwarder(deps: {
  isClosing: () => boolean;
  checkPort: (port: number) => void;
  upstreamCAs: readonly string[];
  leases: CredentialLeaseStore;
  stats: { denied: number; requests: number };
  trackSocket: <T extends net.Socket>(socket: T) => T;
  reportFatal: (error: Error) => void;
}): MitmForwarder {
  const httpServer = http.createServer({ maxHeaderSize: 16 * 1024 }, forward);
  httpServer.requestTimeout = 60_000;
  httpServer.headersTimeout = 15_000;
  httpServer.on('clientError', (_error, socket) => socket.destroy());
  httpServer.on('connect', (_request, socket) => socket.destroy());
  httpServer.on('upgrade', (_request, socket) => socket.destroy());
  httpServer.on('error', deps.reportFatal);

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
        deps.isClosing() ||
        !target ||
        hostCount !== 1 ||
        !validAuthority(request.headers.host, target) ||
        !request.url?.startsWith('/') ||
        request.url.startsWith('//')
      ) {
        deps.stats.denied++;
        fail(403);
        return;
      }
      deps.checkPort(target.port);

      const currentReplacements = deps.leases.activeReplacementsFor(target.host, target.port);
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
        ca: [...deps.upstreamCAs],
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
      deps.stats.requests++;
      upstream.on('socket', deps.trackSocket);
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
        deps.leases.registerStreamAbort(leaseId, abortStream);
      };
      for (const leaseId of touchedLeases) registerLeaseAbort(leaseId);

      const cleanupLeaseAborts = () => deps.leases.unregisterStreamAbort(abortStream);
      upstream.once('close', cleanupLeaseAborts);
      response.once('close', () => {
        cleanupLeaseAborts();
        upstream.destroy();
      });
      request.on('aborted', () => upstream.destroy());
      request.on('error', () => upstream.destroy());

      if (replaceBody) {
        const replacement = new SecretReplacer(
          () => deps.leases.activeReplacementsFor(target.host, target.port),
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
      deps.stats.denied++;
      fail(403);
    }
  }

  function terminate(stream: Duplex, target: TargetMeta, leaf: LeafCert): void {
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
        deps.trackSocket(secured);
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
    tlsServer.on('error', deps.reportFatal);
    tlsServer.emit('connection', stream as unknown as net.Socket);
  }

  return { terminate };
}
