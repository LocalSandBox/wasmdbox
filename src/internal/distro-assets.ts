import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MachineError } from '../errors.js';
import type { BundledDistroInfo } from '../types.js';

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));
const ASSETS_DIR = resolve(MODULE_DIR, '../../assets');
const BUNDLED_DISTRO_MANIFEST = resolve(ASSETS_DIR, 'distro-manifest.json');
export const BUNDLED_KWDATA_TEMPLATE = resolve(ASSETS_DIR, 'distro/kwdata-32g.kwsparse.gz');

interface RawDistroManifest {
  schemaVersion: 1;
  abiVersion: string;
  distro: { file: string; size: number; sha256: string };
  dataDiskTemplate?: { file?: string; sha256?: string };
}

let cachedManifest: RawDistroManifest | undefined;
const verifiedFileHashes = new Map<string, string>();

function readBundledManifest(): RawDistroManifest {
  if (cachedManifest) return cachedManifest;
  if (!fs.existsSync(BUNDLED_DISTRO_MANIFEST)) {
    throw new MachineError('IMAGE_INVALID', `Bundled distro manifest not found: ${BUNDLED_DISTRO_MANIFEST}`);
  }
  let raw: Partial<RawDistroManifest>;
  try {
    raw = JSON.parse(fs.readFileSync(BUNDLED_DISTRO_MANIFEST, 'utf8')) as Partial<RawDistroManifest>;
  } catch (err) {
    throw new MachineError('IMAGE_INVALID', `Malformed bundled distro manifest: ${BUNDLED_DISTRO_MANIFEST}`, {
      cause: err,
    });
  }
  if (
    raw.schemaVersion !== 1 ||
    typeof raw.abiVersion !== 'string' ||
    typeof raw.distro?.file !== 'string' ||
    typeof raw.distro?.sha256 !== 'string' ||
    typeof raw.distro?.size !== 'number'
  ) {
    throw new MachineError('IMAGE_INVALID', `Invalid bundled distro manifest: ${BUNDLED_DISTRO_MANIFEST}`);
  }
  cachedManifest = raw as RawDistroManifest;
  return cachedManifest;
}

/**
 * Resolve the local manifest-pinned Debian 13 arm64 EROFS image.
 * Note: npm tarballs exclude `.erofs` binaries; external consumers should stage `base-debian.erofs`
 * from GitHub Releases and pass `image: { distroPath, sha256 }` to `LinuxMachine.boot()`.
 */
export function resolveBundledDistro(): BundledDistroInfo {
  const manifest = readBundledManifest();
  const distroPath = resolve(ASSETS_DIR, manifest.distro.file);
  if (!fs.existsSync(distroPath)) {
    throw new MachineError('IMAGE_INVALID', `Bundled distro image not found: ${distroPath}`);
  }
  return {
    distroPath,
    sha256: manifest.distro.sha256,
    size: manifest.distro.size,
    abiVersion: manifest.abiVersion,
  };
}

export function readBundledKwdataSha256(): string {
  const manifest = readBundledManifest();
  const sha = manifest.dataDiskTemplate?.sha256;
  if (typeof sha !== 'string' || !sha) {
    throw new MachineError('IMAGE_INVALID', `Missing dataDiskTemplate.sha256 in ${BUNDLED_DISTRO_MANIFEST}`);
  }
  return sha;
}

export async function verifyFileSha256(filePath: string, expectedHex: string, label: string): Promise<void> {
  const st = fs.statSync(filePath);
  const cacheKey = `${filePath}\0${st.size}\0${st.mtimeMs}\0${expectedHex.toLowerCase()}`;
  if (verifiedFileHashes.get(filePath) === cacheKey) return;
  const actual = await new Promise<string>((resolveHash, rejectHash) => {
    const hash = createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', chunk => hash.update(chunk));
    stream.on('error', rejectHash);
    stream.on('end', () => resolveHash(hash.digest('hex')));
  });
  if (actual.toLowerCase() !== expectedHex.toLowerCase()) {
    throw new MachineError(
      'IMAGE_INVALID',
      `${label} SHA-256 mismatch (expected ${expectedHex.slice(0, 12)}..., got ${actual.slice(0, 12)}...)`,
    );
  }
  verifiedFileHashes.set(filePath, cacheKey);
}
