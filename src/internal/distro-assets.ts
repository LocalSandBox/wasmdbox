import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MachineError } from '../errors.js';

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));
const ASSETS_DIR = resolve(MODULE_DIR, '../../assets');
const BUNDLED_DISTRO_MANIFEST = resolve(ASSETS_DIR, 'distro-manifest.json');
export const BUNDLED_KWDATA_TEMPLATE = resolve(ASSETS_DIR, 'distro/kwdata-32g.kwsparse.gz');

const verifiedFileHashes = new Map<string, string>();

export function readBundledKwdataSha256(): string {
  let sha: unknown;
  try {
    sha = JSON.parse(fs.readFileSync(BUNDLED_DISTRO_MANIFEST, 'utf8'))?.dataDiskTemplate?.sha256;
  } catch (cause) {
    throw new MachineError('IMAGE_INVALID', 'Cannot read data disk template manifest', { cause });
  }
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
