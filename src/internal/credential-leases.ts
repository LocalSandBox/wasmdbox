import { randomBytes, randomUUID } from 'node:crypto';
import type { CredentialLease, SecretRuleConfig } from '../types.js';
import { compileDomainPattern, validPort } from './policy.js';
import { SECRET_TOKEN_BYTES, type SecretReplacement } from './secret-replacer.js';

export const GUEST_CA_MOUNT_DIR = '/run/wasmdbox/ca';
export const GUEST_CA_BUNDLE_FILE = '/ca-bundle.crt';
export const GUEST_NODE_EXTRA_CA_FILE = '/node-extra-ca.crt';

export const GUEST_TLS_CA_ENV = Object.freeze({
  SSL_CERT_FILE: `${GUEST_CA_MOUNT_DIR}${GUEST_CA_BUNDLE_FILE}`,
  NODE_EXTRA_CA_CERTS: `${GUEST_CA_MOUNT_DIR}${GUEST_NODE_EXTRA_CA_FILE}`,
  REQUESTS_CA_BUNDLE: `${GUEST_CA_MOUNT_DIR}${GUEST_CA_BUNDLE_FILE}`,
  CURL_CA_BUNDLE: `${GUEST_CA_MOUNT_DIR}${GUEST_CA_BUNDLE_FILE}`,
  GIT_SSL_CAINFO: `${GUEST_CA_MOUNT_DIR}${GUEST_CA_BUNDLE_FILE}`,
});

export const RESERVED_TLS_ENV_NAMES: ReadonlySet<string> = new Set([
  'NODE_OPTIONS',
  'SSL_CERT_DIR',
  'GIT_SSL_CAPATH',
  ...Object.keys(GUEST_TLS_CA_ENV),
]);
const SECRET_TOKEN_PREFIX = 'sandbox-';
const SECRET_RANDOM_BYTES = (SECRET_TOKEN_BYTES - SECRET_TOKEN_PREFIX.length) / 2;

export interface ActiveSecretEntry extends SecretReplacement {
  readonly leaseId: string;
  readonly expiresAt?: number;
  matches(host: string, port: number): boolean;
}

export interface CredentialLeaseStore {
  readonly staticEnv: Readonly<Record<string, string>>;
  grantCredentials(
    secrets: Readonly<Record<string, SecretRuleConfig>>,
    options?: { ttlMs?: number },
  ): CredentialLease;
  activeReplacementsFor(host: string, port: number): ActiveSecretEntry[];
  registerStreamAbort(leaseId: string | undefined, abortStream: () => void): void;
  unregisterStreamAbort(abortStream: () => void): void;
  close(): void;
}

interface LeaseRecord {
  readonly leaseId: string;
  readonly entries: ActiveSecretEntry[];
  readonly streams: Set<() => void>;
  timer?: ReturnType<typeof setTimeout>;
  revoked: boolean;
}

/**
 * Tracks active dynamic `CredentialLease` entries, 128-byte `sandbox-...` placeholder tokens,
 * optional TTL timers, and live stream abort callbacks invoked immediately upon revocation.
 */
export function createCredentialLeaseStore(
  initialSecrets?: Readonly<Record<string, SecretRuleConfig>>,
): CredentialLeaseStore {
  const activeLeases = new Map<string, LeaseRecord>();
  let closed = false;

  function retireRecord(record: LeaseRecord): void {
    if (record.revoked) return;
    record.revoked = true;
    if (record.timer) {
      clearTimeout(record.timer);
      record.timer = undefined;
    }
    activeLeases.delete(record.leaseId);
    for (const abort of [...record.streams]) {
      try { abort(); } catch { /* ignore */ }
    }
    record.streams.clear();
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
    if (closed) throw new TypeError('Managed network backend is closed');
    if (!secrets || typeof secrets !== 'object' || Array.isArray(secrets)) {
      throw new TypeError('secrets must be an object');
    }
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
      if (RESERVED_TLS_ENV_NAMES.has(name)) {
        throw new TypeError(`Secret name cannot replace managed TLS environment variable: ${name}`);
      }
      if (!secret || typeof secret.value !== 'string' || !Array.isArray(secret.hosts) || !secret.hosts.length) {
        throw new TypeError(`Secret ${name} requires a string value and nonempty hosts`);
      }
      const hosts = secret.hosts.map(compileDomainPattern);
      const ports = [...(secret.ports ?? [443])];
      if (!ports.every(validPort)) throw new TypeError(`Secret ${name} ports must be 1..65535`);
      const token = `${SECRET_TOKEN_PREFIX}${randomBytes(SECRET_RANDOM_BYTES).toString('hex')}`;
      env[name] = token;
      return {
        leaseId,
        token: Buffer.from(token),
        value: Buffer.from(secret.value),
        expiresAt,
        matches: (host, port) => ports.includes(port) && hosts.some(fn => fn(host)),
      };
    });

    const record: LeaseRecord = {
      leaseId,
      entries,
      streams: new Set<() => void>(),
      revoked: false,
    };
    activeLeases.set(leaseId, record);

    const revoke = () => retireRecord(record);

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

  function registerStreamAbort(leaseId: string | undefined, abortStream: () => void): void {
    if (!leaseId) return;
    const lease = activeLeases.get(leaseId);
    if (!lease || lease.revoked) {
      abortStream();
      return;
    }
    lease.streams.add(abortStream);
  }

  function unregisterStreamAbort(abortStream: () => void): void {
    for (const lease of activeLeases.values()) {
      lease.streams.delete(abortStream);
    }
  }

  function close(): void {
    closed = true;
    for (const lease of [...activeLeases.values()]) {
      retireRecord(lease);
    }
    activeLeases.clear();
  }

  const staticLease =
    initialSecrets && Object.keys(initialSecrets).length > 0 ? grantCredentials(initialSecrets) : undefined;

  return {
    staticEnv: staticLease ? staticLease.env : Object.freeze({}),
    grantCredentials,
    activeReplacementsFor,
    registerStreamAbort,
    unregisterStreamAbort,
    close,
  };
}
