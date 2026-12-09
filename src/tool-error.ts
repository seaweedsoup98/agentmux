/** Stable codes of MCP tool errors. Any error thrown without one is reported as FAILED. */
export type ToolErrorCode =
  | 'INVALID_INPUT'
  | 'NOT_FOUND'
  | 'AMBIGUOUS_NAME'
  | 'DUPLICATE_NAME'
  | 'PERMISSION_DENIED'
  | 'SELF_SEND'
  | 'HOST_DEAD'
  | 'SESSION_CONFLICT'
  | 'AGENT_DISABLED'
  | 'BROKER_UNAVAILABLE'
  | 'JOB_NOT_STARTED'
  | 'NOT_RUNNING'
  | 'AGENT_STOPPED'
  | 'RECOVERY_REQUIRED'
  | 'NOT_RECOVERABLE'
  | 'EFFECTS_NOT_CHECKED'
  | 'FAILED';

/** What every failed tool call returns: what went wrong, a stable code, and what to do next. */
export interface ToolErrorPayload {
  error: string;
  code: ToolErrorCode;
  next: string;
}

/** An error that knows its tool error code and next step, thrown where the cause is known. */
export class ToolError extends Error {
  constructor(
    readonly code: ToolErrorCode,
    message: string,
    readonly next: string,
  ) {
    super(message);
    this.name = 'ToolError';
  }
}
