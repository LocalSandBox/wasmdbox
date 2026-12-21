import type { MemoryFs } from 'unkernel/node';
import { MachineError } from '../errors.js';

const textEncoder = new TextEncoder();

export function stageMemoryRoot(
  jobsFs: MemoryFs,
  rootRelDir: string,
  virtualPath: string,
  rawFiles: Readonly<Record<string, Uint8Array | string>>,
): string {
  if (typeof rawFiles !== 'object' || rawFiles === null || Array.isArray(rawFiles)) {
    throw new MachineError('INVALID_OPTIONS', `Memory root ${virtualPath}.files must be an object`);
  }

  jobsFs.mkdirp(rootRelDir, { mode: 0o555 });
  for (const [relPath, value] of Object.entries(rawFiles)) {
    if (!relPath || relPath === '.' || relPath === '..' || /[/\\\0]/.test(relPath)) {
      throw new MachineError('INVALID_OPTIONS', `Invalid memory file name under ${virtualPath}: ${JSON.stringify(relPath)}`);
    }
    if (typeof value !== 'string' && !(value instanceof Uint8Array)) {
      throw new MachineError('INVALID_OPTIONS', `${virtualPath}/${relPath} must be a string or Uint8Array`);
    }
    // MemoryFs.writeFile snapshots with slice(). Buffer.slice() would alias the caller's bytes.
    const bytes = typeof value === 'string'
      ? textEncoder.encode(value)
      : new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    jobsFs.writeFile(`${rootRelDir}/${relPath}`, bytes, { mode: 0o444 });
  }

  return `/run/wasmdbox/jobs${rootRelDir}:${virtualPath}:ro`;
}
