import * as fs from 'node:fs';
import * as os from 'node:os';
import { isAbsolute, resolve } from 'node:path';
import { MachineError } from '../errors.js';
import type { SpawnOptions } from '../types.js';
import { DEFAULT_OUTPUT_BYTES } from './process-io.js';

export function canonicalizeHostPath(hostPath: string): string {
  if (typeof hostPath !== 'string' || !hostPath) {
    throw new MachineError('INVALID_OPTIONS', 'hostPath must be a non-empty string');
  }
  const resolved = isAbsolute(hostPath) ? hostPath : resolve(hostPath);
  try {
    return process.platform === 'win32' ? fs.realpathSync.native(resolved) : fs.realpathSync(resolved);
  } catch (err) {
    throw new MachineError('MOUNT_FAILED', `Host path could not be resolved: ${resolved}`, { cause: err });
  }
}

export function defaultCpus(): number {
  const hostCpus = os.cpus().length || 2;
  return Math.min(4, Math.max(2, Math.floor(hostCpus / 2)));
}

export function defaultMemoryMiB(): number {
  const totalGiB = os.totalmem() / (1024 ** 3);
  return totalGiB >= 30 ? 4096 : 2048;
}

export function validateEnv(env: Readonly<Record<string, string>> | undefined): void {
  if (!env) return;
  if (typeof env !== 'object' || Array.isArray(env)) {
    throw new MachineError('INVALID_OPTIONS', 'env must be an object');
  }
  for (const [k, v] of Object.entries(env)) {
    if (!k || /[=\0]/.test(k) || typeof v !== 'string' || v.includes('\0')) {
      throw new MachineError('INVALID_OPTIONS', `Invalid env entry: ${k}`);
    }
  }
}

export function validateSpawnArguments(
  argv: readonly string[],
  options: SpawnOptions,
): { outputBytes: number | null; rawBinaryStdout: boolean } {
  if (!Array.isArray(argv) || argv.length === 0 || argv.some(a => typeof a !== 'string' || a.includes('\0')) || !argv[0]) {
    throw new MachineError('INVALID_OPTIONS', 'argv must be a nonempty array of strings without NUL bytes');
  }
  validateEnv(options.env);
  if (options.memoryMaxBytes !== undefined && (!Number.isSafeInteger(options.memoryMaxBytes) || options.memoryMaxBytes <= 0)) {
    throw new MachineError('INVALID_OPTIONS', 'memoryMaxBytes must be a positive safe integer');
  }
  if (options.pidsMax !== undefined && (!Number.isSafeInteger(options.pidsMax) || options.pidsMax <= 0)) {
    throw new MachineError('INVALID_OPTIONS', 'pidsMax must be a positive safe integer');
  }
  if (options.timeoutMs !== undefined && (!Number.isSafeInteger(options.timeoutMs) || options.timeoutMs <= 0)) {
    throw new MachineError('INVALID_OPTIONS', 'timeoutMs must be a positive safe integer');
  }
  const rawBinaryStdout = options.rawBinaryStdout === true;
  const outputBytes = options.outputBytes === null ? null : options.outputBytes ?? DEFAULT_OUTPUT_BYTES;
  if (outputBytes !== null && (!Number.isSafeInteger(outputBytes) || outputBytes < 0)) {
    throw new MachineError('INVALID_OPTIONS', 'outputBytes must be a non-negative safe integer or null');
  }
  return { outputBytes, rawBinaryStdout };
}
