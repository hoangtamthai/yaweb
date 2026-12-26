import { Logger } from "./logger.js";

export enum ErrorName {
  ERROR = "Error",
  UNKNOWN = "Unknown Error",
  MANIFEST_VALIDATION = "[MANIFEST] Validation Error",
  INPUT_VALIDATION = "[INPUT] Validation Error",
  MANIFEST_NOT_FOUND = "[MANIFEST] Not Found",
  APPROVAL_REQUIRED = "[APPROVAL] Required",
  IDEMPOTENCY_CONFLICT = "[IDEMPOTENCY] Conflict",
  IDEMPOTENCY_IN_PROGRESS = "[IDEMPOTENCY] In Progress",
  EXECUTION = "[RUNNER] Execution Error",
  VERIFICATION = "[VERIFY] Verification Error",
  INDEXER = "[INDEXER] Error",
  AUTH = "[AUTH] Error",
  VAULT = "[VAULT] Error",
  DB_LOCK = "[DB] Lock Error",
  DB_FOREIGN_KEY = "[DB] Foreign Key Error",
  DB_UNIQUE = "[DB] Unique Error",
}

export class YawebError extends Error {
  public readonly statusCode: number;
  public readonly details?: unknown;

  constructor(name: ErrorName, message: string, statusCode = 500, details?: unknown) {
    super(`${name} | ${message}`);
    this.name = name;
    this.statusCode = statusCode;
    this.details = details;
  }
}

export class ManifestValidationError extends YawebError {
  constructor(message: string, details?: unknown) {
    super(ErrorName.MANIFEST_VALIDATION, message, 400, details);
  }
}

export class InputValidationError extends YawebError {
  constructor(message: string, details?: unknown) {
    super(ErrorName.INPUT_VALIDATION, message, 400, details);
  }
}

export class ManifestNotFoundError extends YawebError {
  constructor(message: string) {
    super(ErrorName.MANIFEST_NOT_FOUND, message, 404);
  }
}

export class ApprovalRequiredError extends YawebError {
  constructor(message: string) {
    super(ErrorName.APPROVAL_REQUIRED, message, 403);
  }
}

export class IdempotencyConflictError extends YawebError {
  constructor(message: string) {
    super(ErrorName.IDEMPOTENCY_CONFLICT, message, 409);
  }
}

export class IdempotencyInProgressError extends YawebError {
  constructor(message: string) {
    super(ErrorName.IDEMPOTENCY_IN_PROGRESS, message, 409);
  }
}

export class ExecutionError extends YawebError {
  constructor(message: string, details?: unknown) {
    super(ErrorName.EXECUTION, message, 502, details);
  }
}

export class VerificationError extends YawebError {
  constructor(message: string, details?: unknown) {
    super(ErrorName.VERIFICATION, message, 422, details);
  }
}

export class IndexerError extends YawebError {
  constructor(message: string, details?: unknown) {
    super(ErrorName.INDEXER, message, 400, details);
  }
}

export class AuthError extends YawebError {
  constructor(message: string) {
    super(ErrorName.AUTH, message, 401);
  }
}

export class VaultError extends YawebError {
  constructor(message: string) {
    super(ErrorName.VAULT, message, 500);
  }
}

export function handleError(
  error: unknown,
  logger: Logger = new Logger("ERROR"),
  message = "",
): Error {
  if (
    error instanceof ManifestValidationError ||
    error instanceof InputValidationError ||
    error instanceof ManifestNotFoundError ||
    error instanceof ApprovalRequiredError ||
    error instanceof IdempotencyConflictError ||
    error instanceof IdempotencyInProgressError ||
    error instanceof AuthError
  ) {
    logger.warn(`${message} | ${error.message}`);
    return error;
  }

  if (
    error instanceof ExecutionError ||
    error instanceof VerificationError ||
    error instanceof IndexerError ||
    error instanceof VaultError
  ) {
    logger.error(`${message} | ${error.message}`);
    return error;
  }

  if (error instanceof Error) {
    const errMsg = error.message.toLowerCase();
    if (errMsg.includes("database is locked") || errMsg.includes("busy")) {
      error.name = ErrorName.DB_LOCK;
      logger.error(`${message} | ${error.message}`);
      return error;
    }
    if (errMsg.includes("foreign key")) {
      error.name = ErrorName.DB_FOREIGN_KEY;
      logger.warn(`${message} | ${error.message}`);
      return error;
    }
    if (errMsg.includes("unique")) {
      error.name = ErrorName.DB_UNIQUE;
      logger.warn(`${message} | ${error.message}`);
      return error;
    }
    error.name = ErrorName.ERROR;
    logger.error(`${message} | ${error.message}`);
    return error;
  }

  const wrapped = new Error(`${ErrorName.UNKNOWN} | ${JSON.stringify(error)}`);
  wrapped.name = ErrorName.UNKNOWN;
  logger.error(`${message} | ${wrapped.message}`);
  return wrapped;
}
