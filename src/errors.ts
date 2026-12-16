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
    case 'STDIN_FAILED':
      return 'Cannot write to command stdin';
  }
}

export class CommandError extends Error {
  override readonly name = 'CommandError';
  readonly result?: CommandResult;

  constructor(code: CommandErrorCode, messageOrResult?: string | CommandResult, maybeResult?: CommandResult) {
    const message = typeof messageOrResult === 'string' ? messageOrResult : commandErrorMessage(code);
    super(message);
    this.code = code;
    this.result = typeof messageOrResult === 'object' ? messageOrResult : maybeResult;
  }

  readonly code: CommandErrorCode;
}
