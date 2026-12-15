import type { CommandResult } from './types.js';

export type MachineErrorCode =
  | 'INVALID_OPTIONS'
  | 'STARTUP_TIMEOUT'
  | 'STARTUP_ABORTED'
  | 'BOOT_FAILED'
  | 'IMAGE_INVALID'
  | 'DISK_LOCKED'
  | 'MACHINE_CLOSED'
  | 'MACHINE_FAILED'
  | 'PROXY_FAILED'
  | 'MOUNT_FAILED'
  | 'TERMINATION_FAILED'
  | 'CLOSE_FAILED';

export class MachineError extends Error {
  override readonly name = 'MachineError';
  constructor(readonly code: MachineErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
  }
}

export type CommandErrorCode =
  | 'NON_ZERO_EXIT'
  | 'TIMEOUT'
  | 'ABORTED'
  | 'KILLED'
  | 'TERMINATION_FAILED'
  | 'COMMAND_NOT_FOUND'
  | 'STDIN_FAILED';

export class CommandError extends Error {
  override readonly name = 'CommandError';
  constructor(readonly code: CommandErrorCode, message: string, readonly result?: CommandResult) {
    super(message);
  }
}
