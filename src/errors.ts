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
  | 'MOUNT_FAILED'
  | 'TERMINATION_FAILED';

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
  | 'COMMAND_NOT_FOUND';

export function commandErrorMessage(code: CommandErrorCode): string {
  switch (code) {
    case 'TIMEOUT':
      return 'Command timed out';
    case 'ABORTED':
      return 'Command was cancelled';
    case 'KILLED':
      return 'Command was terminated';
    case 'NON_ZERO_EXIT':
      return 'Command exited with a nonzero status';
    case 'TERMINATION_FAILED':
      return 'Command process tree termination could not be confirmed';
    case 'COMMAND_NOT_FOUND':
      return 'Command not found';
  }
}

export class CommandError extends Error {
  override readonly name = 'CommandError';
  constructor(readonly code: CommandErrorCode, readonly result?: CommandResult) {
    super(commandErrorMessage(code));
  }
}
