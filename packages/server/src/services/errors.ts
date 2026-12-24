import { message } from '../messages.ts';

/**
 * gRPC status codes the local server can emit (canonical values).
 * https://github.com/grpc/grpc/blob/master/doc/statuscodes.md
 */
export const GRPC_STATUS = {
  OK: 0,
  INVALID_ARGUMENT: 3,
  PERMISSION_DENIED: 7,
  /** The request is well-formed but the current state forbids it. */
  FAILED_PRECONDITION: 9,
  UNIMPLEMENTED: 12,
  INTERNAL: 13,
  UNAUTHENTICATED: 16,
} as const;

/**
 * Application-level error codes (`ErrorCode` enum in the game client, carried
 * in the `x-error-code` response header as a decimal string).
 */
export const ERROR_CODE = {
  /** `s_ErrorCode_InvalidArgument`: the request failed validation. */
  INVALID_ARGUMENT: 2001,
  /** `s_ErrorCode_Unauthenticated`: the session/token is no longer valid. */
  UNAUTHENTICATED: 2004,
  /**
   * `s_ErrorCode_DateChanged`: client returns to title; used for forced relog
   * after event changes (mirrors Solis' daily-relogin title action).
   */
  DATE_CHANGED: 1003,
  /** `s_ErrorCode_PasswordMigrationFailed`: the given id/password did not match. */
  PASSWORD_MIGRATION_FAILED: 3003,
  /** `s_ErrorCode_PasswordInvalid`: the link password format was rejected. */
  PASSWORD_INVALID: 3004,
  /** `s_ErrorCode_MigrationTargetNotFound`: the one-time token expired/used. */
  MIGRATION_TARGET_NOT_FOUND: 3009,
  /** `s_ErrorCode_ConditionInvalid`: a master/event condition is not met. */
  CONDITION_INVALID: 3010,
  /** `s_ErrorCode_ResourceNotEnough`: the player lacks the item/currency spent. */
  RESOURCE_NOT_ENOUGH: 3011,
  /** `s_ErrorCode_FunctionLocked`: the RPC has no server-side handler yet. */
  FUNCTION_LOCKED: 3022,
  /** `s_ErrorCode_EventConditionInvalid`: the event state forbids the action. */
  EVENT_CONDITION_INVALID: 3024,
  /** `s_ErrorCode_NotInCoolTime`: the target is not on cool time (reset refused). */
  NOT_IN_COOL_TIME: 3029,
  /** `ErrorCode_AlreadyMaximumStamina`: a stamina item was used at full stamina. */
  ALREADY_MAXIMUM_STAMINA: 3028,
} as const;

/**
 * Error actions (`x-error-action` header) select the client-side handler:
 * `title` → back to the title screen (i.e. re-login), `store` → update dialog,
 * `retry` → retry dialog, `home` → dialog, then back to the home screen,
 * `continue_dialog` → one dialog, then Complete without re-sending the request,
 * `continue_toast` → toast only, without re-sending the request. Plain
 * `continue` is not a client case and falls through to the generic retry dialog.
 * Unknown/absent also means a generic dialog.
 */
export const ERROR_ACTION = {
  TITLE: 'title',
  RETRY: 'retry',
  HOME: 'home',
  CONTINUE: 'continue',
  CONTINUE_DIALOG: 'continue_dialog',
  CONTINUE_TOAST: 'continue_toast',
  NONE: 'none',
} as const;

/**
 * Dialog body for RPCs that have no server-side handler: the client shows it
 * and then returns to the home screen.
 */
export const NOT_IMPLEMENTED_MESSAGE = message('notImplemented');

/**
 * Dialog body shown before the title screen when published event state changed
 * since the session started (forced relog).
 */
export const EVENT_RELOG_MESSAGE = message('eventRelogRequired');

/**
 * Error sent when Auth:Login meets an unbound UID on an invite/closed server.
 * One place to retune how the client handles it.
 */
export const INVITE_ONLY_LOGIN_ERROR = {
  code: ERROR_CODE.FUNCTION_LOCKED,
  action: ERROR_ACTION.TITLE,
  grpcStatus: GRPC_STATUS.PERMISSION_DENIED,
} as const;

export class RpcError extends Error {
  readonly grpcStatus: number;

  constructor(message: string, grpcStatus: number) {
    super(message);
    this.name = 'RpcError';
    this.grpcStatus = grpcStatus;
  }
}

/**
 * The caller's identity could not be established: the `x-auth-token` header is
 * missing, or the JWT does not verify (bad signature / expired / wrong aud).
 *
 * Handlers signal this condition by throwing an error whose message ends in
 * `unauthenticated` (e.g. `throw new Error('Gacha:Draw: unauthenticated')`);
 * `isUnauthenticatedError()` recognises both those and this class, so the
 * server can answer with gRPC `UNAUTHENTICATED` (16) instead of HTTP 500.
 */
export class UnauthenticatedError extends RpcError {
  constructor(message = 'unauthenticated') {
    super(message, GRPC_STATUS.UNAUTHENTICATED);
    this.name = 'UnauthenticatedError';
  }
}

/**
 * The RPC exists in the generated endpoint map but the server has no handler
 * for it yet. Answer with gRPC `UNIMPLEMENTED` (12) and a dialog that returns
 * to the home screen (`ERROR_CODE.FUNCTION_LOCKED` + `ERROR_ACTION.HOME`)
 * instead of an empty success body, which the client would silently accept.
 */
export class NotImplementedError extends RpcError {
  constructor(name: string) {
    super(`${name}: not implemented`, GRPC_STATUS.UNIMPLEMENTED);
    this.name = 'NotImplementedError';
  }
}

/**
 * An RPC failure that carries the application-level metadata the client reads
 * from the response (`x-error-code` / `x-error-action`) instead of a generic
 * dialog. The server catch maps it onto `sendGrpcError` directly.
 *
 * `grpcStatus` defaults to UNAUTHENTICATED (16), which is what the client
 * already routes to its re-login/dialog flow. Callers that need a specific
 * canonical status (e.g. FAILED_PRECONDITION) pass it explicitly.
 */
export class AppRpcError extends RpcError {
  readonly code: number;
  readonly action: string;

  constructor(
    code: number,
    action: string,
    message: string,
    grpcStatus: number = GRPC_STATUS.UNAUTHENTICATED,
  ) {
    super(message, grpcStatus);
    this.name = 'AppRpcError';
    this.code = code;
    this.action = action;
  }
}

export function rejectRequest(message: string, code: number = ERROR_CODE.CONDITION_INVALID): never {
  throw new AppRpcError(code, ERROR_ACTION.CONTINUE_DIALOG, message);
}

export function isAppRpcError(err: unknown): err is AppRpcError {
  return err instanceof AppRpcError;
}

/**
 * Action used by every migration error. Kept as one constant so switching the
 * client-side handler later is a one-line change.
 */
export const MIGRATION_ERROR_ACTION = ERROR_ACTION.CONTINUE;

/**
 * Link-password failures short-circuit in the client's
 * `AccountManager.Migration.MigrateByPasswordAsync` on 3003/3004 after the
 * global handler completes. The dialog is therefore the only feedback, and the
 * player stays on the data-linkage sheet so they can reopen the password form.
 */
export const MIGRATE_PASSWORD_ERROR_ACTION = ERROR_ACTION.CONTINUE_DIALOG;

const UNAUTHENTICATED_MESSAGE = /unauthenticated\b/i;

export function isUnauthenticatedError(err: unknown): boolean {
  if (err instanceof UnauthenticatedError) return true;
  return err instanceof Error && UNAUTHENTICATED_MESSAGE.test(err.message);
}

export function isNotImplementedError(e: unknown): e is NotImplementedError {
  return e instanceof NotImplementedError;
}

/**
 * Percent-encode a status message for the `grpc-message` trailer: gRPC requires
 * it to be printable ASCII (spaces and `%` included), otherwise .NET rejects
 * the whole response.
 */
export function encodeGrpcMessage(message: string): string {
  return encodeURIComponent(message).replace(/%20/g, ' ');
}

/**
 * Encode a gRPC binary metadata header value: the header is `-bin`-suffixed, so
 * its wire value is the base64 of the raw UTF-8 bytes.
 */
export function encodeBinHeader(text: string): string {
  return Buffer.from(text, 'utf8').toString('base64');
}
