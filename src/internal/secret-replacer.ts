import { Transform, type TransformCallback } from 'node:stream';

export const SECRET_TOKEN_BYTES = 128;

export interface SecretReplacement {
  readonly leaseId?: string;
  readonly token: Buffer;
  readonly value: Buffer;
}

/** Scan the original input once: inserted values never become replacement input. */
export function replaceSecrets(
  input: Buffer,
  replacements: readonly SecretReplacement[],
  onMatch?: (leaseId: string | undefined) => void,
): Buffer {
  const chunks: Buffer[] = [];
  replacePrefix(input, input.length, replacements, chunk => chunks.push(chunk), onMatch);
  return Buffer.concat(chunks);
}

/**
 * Binary-safe streaming replacement with at most 127 bytes retained between chunks.
 * Queries active replacements dynamically on every chunk so revoked leases stop substituting immediately.
 */
export class SecretReplacer extends Transform {
  #pending: Buffer = Buffer.alloc(0);

  constructor(
    private readonly getReplacements: () => readonly SecretReplacement[],
    private readonly onMatch?: (leaseId: string | undefined) => void,
  ) {
    super();
  }

  override _transform(chunk: Buffer, _encoding: BufferEncoding, callback: TransformCallback): void {
    try {
      const replacements = this.getReplacements();
      for (const { token } of replacements) {
        if (token.length !== SECRET_TOKEN_BYTES) {
          throw new TypeError('Secret tokens must contain 128 bytes');
        }
      }
      const input = this.#pending.length ? Buffer.concat([this.#pending, chunk]) : chunk;
      const safeLength = Math.max(0, input.length - (SECRET_TOKEN_BYTES - 1));
      const consumed = replacePrefix(input, safeLength, replacements, data => this.push(data), this.onMatch);
      this.#pending = Buffer.from(input.subarray(consumed));
      callback();
    } catch (error) {
      callback(error as Error);
    }
  }

  override _flush(callback: TransformCallback): void {
    try {
      if (this.#pending.length) {
        const replacements = this.getReplacements();
        const out = replaceSecrets(this.#pending, replacements, this.onMatch);
        if (out.length) this.push(out);
      }
      this.#pending = Buffer.alloc(0);
      callback();
    } catch (error) {
      callback(error as Error);
    }
  }
}

function replacePrefix(
  input: Buffer,
  safeLength: number,
  replacements: readonly SecretReplacement[],
  emit: (chunk: Buffer) => void,
  onMatch?: (leaseId: string | undefined) => void,
): number {
  let cursor = 0;
  while (cursor < safeLength) {
    let first = safeLength;
    let match: SecretReplacement | undefined;
    for (const replacement of replacements) {
      const index = input.indexOf(replacement.token, cursor);
      if (index !== -1 && index < first) {
        first = index;
        match = replacement;
      }
    }
    if (!match) break;
    if (first > cursor) emit(input.subarray(cursor, first));
    onMatch?.(match.leaseId);
    if (match.value.length) emit(match.value);
    cursor = first + match.token.length;
  }
  if (cursor < safeLength) {
    emit(input.subarray(cursor, safeLength));
    cursor = safeLength;
  }
  return cursor;
}
