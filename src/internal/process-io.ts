import { Readable, Writable } from 'node:stream';
import type { MemoryFs } from 'unkernel/node';

export const DEFAULT_OUTPUT_BYTES = 512 * 1024;
const LARGE_SCRIPT_THRESHOLD_BYTES = 8 * 1024;
const LARGE_ARGV_THRESHOLD_BYTES = 32 * 1024;

/**
 * Stages large shell scripts (> 8 KiB) or oversized non-shell argv (> 32 KiB) into a read-only
 * `MemoryFs` job file so commands safely clear `unkernel` `TTY_MAX_PAYLOAD` (64 KiB) and Linux `MAX_ARG_STRLEN`.
 */
const SHELL_EXECUTABLES = new Set(['bash', '/bin/bash', '/usr/bin/bash', 'sh', '/bin/sh', '/usr/bin/sh']);

export function prepareLargeArgvJob(
  jobsFs: MemoryFs,
  runId: string,
  argv: readonly string[],
): { effectiveArgv: string[]; jobFileName?: string } {
  const effectiveArgv = [...argv];
  const totalArgvBytes = effectiveArgv.reduce((sum, s) => sum + Buffer.byteLength(s, 'utf8') + 1, 0);
  if (
    effectiveArgv.length === 3 &&
    SHELL_EXECUTABLES.has(effectiveArgv[0]!) &&
    (effectiveArgv[1] === '-c' || effectiveArgv[1] === '-lc') &&
    Buffer.byteLength(effectiveArgv[2]!, 'utf8') > LARGE_SCRIPT_THRESHOLD_BYTES
  ) {
    const jobFileName = `/${runId}.sh`;
    jobsFs.writeFile(jobFileName, effectiveArgv[2]!, { mode: 0o444 });
    return {
      jobFileName,
      effectiveArgv:
        effectiveArgv[1] === '-lc'
          ? [effectiveArgv[0]!, '-l', '/run/wasmdbox/job']
          : [effectiveArgv[0]!, '/run/wasmdbox/job'],
    };
  }
  if (totalArgvBytes > LARGE_ARGV_THRESHOLD_BYTES) {
    const runnerScript =
      "const a=JSON.parse(require('fs').readFileSync('/run/wasmdbox/job','utf8'));" +
      "const r=require('child_process').spawnSync(a[0],a.slice(1),{stdio:'inherit'});" +
      'process.exit(r.status??1)';
    const jobFileName = `/${runId}.json`;
    jobsFs.writeFile(jobFileName, JSON.stringify(effectiveArgv), { mode: 0o444 });
    return { jobFileName, effectiveArgv: ['node', '-e', runnerScript] };
  }
  return { effectiveArgv };
}

export function createStdinBridge(
  guestStdin: WritableStream<Uint8Array | string>,
  mode: 'pipe' | 'closed' | undefined,
): { stdin: Writable | null; closeStdin: () => Promise<void> } {
  const stdinWriter = guestStdin.getWriter();
  let stdinClosed = false;

  const closeStdin = async () => {
    if (stdinClosed) return;
    stdinClosed = true;
    try { await stdinWriter.close(); } catch { /* ignore */ }
  };

  if (mode !== 'pipe') {
    void closeStdin();
    return { stdin: null, closeStdin };
  }

  const stdin = new Writable({
    write(chunk: Buffer | string, _enc, callback) {
      const payload =
        typeof chunk === 'string'
          ? chunk
          : new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
      stdinWriter.write(payload).then(() => callback(), err => callback(err as Error));
    },
    final(callback) {
      closeStdin().then(() => callback(), err => callback(err as Error));
    },
    destroy(_err, callback) {
      closeStdin().then(() => callback(null), () => callback(null));
    },
  });
  stdin.on('error', () => {});
  return { stdin, closeStdin };
}

export async function drainStream(
  source: ReadableStream<Uint8Array>,
  target: Readable,
  maxBytes: number | null,
  rawBinary: boolean,
): Promise<{ text: string; truncated: boolean }> {
  const reader = source.getReader();
  const decoder = rawBinary ? null : new TextDecoder('utf-8', { fatal: false });
  const parts: string[] = [];
  let capturedBytes = 0;
  let truncated = false;

  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;

      if (rawBinary) {
        if (!target.destroyed) target.push(Buffer.from(value));
        continue;
      }

      if (maxBytes === null) {
        if (!target.destroyed) target.push(Buffer.from(value));
        parts.push(decoder!.decode(value, { stream: true }));
        capturedBytes += value.byteLength;
        continue;
      }

      const remaining = maxBytes - capturedBytes;
      if (remaining > 0) {
        const slice = value.byteLength > remaining ? value.subarray(0, remaining) : value;
        if (!target.destroyed) target.push(Buffer.from(slice));
        parts.push(decoder!.decode(slice, { stream: true }));
        capturedBytes += slice.byteLength;
        if (value.byteLength > remaining) truncated = true;
      } else {
        truncated = true;
      }
    }
    if (decoder && !truncated) {
      const tail = decoder.decode();
      if (tail) parts.push(tail);
    }
  } catch {
    // Stream aborted or closed during teardown.
  } finally {
    try { reader.releaseLock(); } catch { /* ignore */ }
    if (!target.destroyed) target.push(null);
  }
  return { text: parts.join(''), truncated };
}
