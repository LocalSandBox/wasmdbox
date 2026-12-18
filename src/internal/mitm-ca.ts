import tls from 'node:tls';
import { randomBytes, X509Certificate } from 'node:crypto';
import * as x509 from '@peculiar/x509';

export interface LeafCert {
  readonly key: string;
  readonly cert: string;
  readonly expiresAt: number;
}

export interface MitmCa {
  /** Extra CA PEM for Node (`NODE_EXTRA_CA_CERTS`): ephemeral root CA first, followed by deduplicated host non-bundled CAs. */
  readonly caCertPem: string;
  /** Full CA bundle PEM: ephemeral root CA + deduplicated default/system/extra/caller CAs (`SSL_CERT_FILE`, `CURL_CA_BUNDLE`). */
  readonly caBundlePem: string;
  /** Upstream TLS verification roots (deduplicated default/system/extra/caller CAs, excluding ephemeral MITM CA). */
  readonly upstreamCAs: readonly string[];
  leafFor(host: string): Promise<LeafCert>;
  close(): void;
}

const PEM_CERT_BLOCK = /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g;

function parseNormalizedCerts(
  inputs: readonly string[],
  strict: boolean,
): Array<{ fingerprint: string; pem: string }> {
  const out: Array<{ fingerprint: string; pem: string }> = [];
  for (const input of inputs) {
    const blocks = input.match(PEM_CERT_BLOCK);
    if (!blocks || blocks.length === 0) {
      if (strict) throw new TypeError('Invalid CA certificate PEM in caCerts');
      continue;
    }
    for (const block of blocks) {
      try {
        const cert = new X509Certificate(block);
        out.push({ fingerprint: cert.fingerprint256, pem: cert.toString().trim() });
      } catch {
        if (strict) throw new TypeError('Invalid CA certificate PEM in caCerts');
      }
    }
  }
  return out;
}

const MAX_LEAF_CERTIFICATES = 128;
const ROOT_CA_LIFETIME_MS = 90 * 24 * 60 * 60 * 1000;
const LEAF_CERT_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;
const LEAF_CERT_RENEW_MARGIN_MS = 24 * 60 * 60 * 1000;

/**
 * Mints a 90-day ephemeral in-memory ECDSA P-256 Root CA with RFC 5280 SKI/AKI extensions
 * (required by OpenSSL 3.x / Python 3.13 `VERIFY_X509_STRICT`) and an LRU cache of 7-day leaf certs.
 */
export async function createMitmCa(extraCaCerts?: readonly string[]): Promise<MitmCa> {
  if (extraCaCerts?.some(cert => typeof cert !== 'string')) {
    throw new TypeError('CA certificates must be strings');
  }

  const bundledFingerprints = new Set(
    parseNormalizedCerts(tls.getCACertificates('bundled'), false).map(c => c.fingerprint),
  );
  const callerParsed = extraCaCerts ? parseNormalizedCerts(extraCaCerts, true) : [];
  const seen = new Set<string>();
  const upstreamEntries: Array<{ fingerprint: string; pem: string }> = [];
  for (const entry of [
    ...parseNormalizedCerts(tls.getCACertificates('default'), false),
    ...parseNormalizedCerts(tls.getCACertificates('system'), false),
    ...parseNormalizedCerts(tls.getCACertificates('extra'), false),
    ...callerParsed,
  ]) {
    if (seen.has(entry.fingerprint)) continue;
    seen.add(entry.fingerprint);
    upstreamEntries.push(entry);
  }
  const upstreamCAs = upstreamEntries.map(c => c.pem);
  const hostExtraCAs = upstreamEntries
    .filter(c => !bundledFingerprints.has(c.fingerprint))
    .map(c => c.pem);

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
  const rootPem = caCertObj.toString('pem').trim();
  const caBundlePem = [rootPem, ...upstreamCAs].join('\n') + '\n';
  const nodeExtraCaPem = [rootPem, ...hostExtraCAs].join('\n') + '\n';

  const leaves = new Map<string, { promise: Promise<LeafCert>; ready: boolean }>();
  let closed = false;

  async function leafFor(host: string): Promise<LeafCert> {
    if (closed) throw new Error('Secrets proxy is closed');
    const cached = leaves.get(host);
    if (cached) {
      const resolved = await cached.promise;
      if (closed) throw new Error('Secrets proxy is closed');
      if (resolved.expiresAt - Date.now() > LEAF_CERT_RENEW_MARGIN_MS) {
        if (leaves.get(host) === cached) {
          leaves.delete(host);
          leaves.set(host, cached);
        }
        return resolved;
      }
      if (leaves.get(host) === cached) {
        leaves.delete(host);
      }
    }
    if (leaves.size >= MAX_LEAF_CERTIFICATES) {
      const evict = [...leaves].find(([, entry]) => entry.ready)?.[0];
      if (evict === undefined) throw new Error('Certificate cache is busy');
      leaves.delete(evict);
    }
    const expiresAt = Math.min(Date.now() + LEAF_CERT_LIFETIME_MS, caExpiresAt - 60_000);
    let entryRef: { promise: Promise<LeafCert>; ready: boolean } | undefined;
    const promise = (async (): Promise<LeafCert> => {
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
      if (entryRef) entryRef.ready = true;
      return { key: keyPem, cert: leafCertObj.toString('pem'), expiresAt };
    })().catch(error => {
      if (entryRef && leaves.get(host) === entryRef) leaves.delete(host);
      throw error;
    });
    const entry = { promise, ready: false };
    entryRef = entry;
    leaves.set(host, entry);
    return promise;
  }

  function close(): void {
    closed = true;
    leaves.clear();
  }

  return {
    caCertPem: nodeExtraCaPem,
    caBundlePem,
    upstreamCAs,
    leafFor,
    close,
  };
}
