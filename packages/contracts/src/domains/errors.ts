// How a domain service refuses a request in a way its caller can act on. The tool server returns it
// to the model as a ToolError (10.3); the API returns it as RFC 9457 problem+json (10.4). Failures
// nobody can act on (a bug, a lost database connection) stay ordinary errors, and a vendor's failure
// stays a VendorError.

import type { ToolErrorCode } from '../tools.ts';

/** The same codes the model sees (ToolErrorCodeSchema in tools.ts), so the tool server maps them one to one. */
export type DomainErrorCode = ToolErrorCode;

/** The HTTP status the API answers each code with, as problem+json (10.4). */
export const DOMAIN_ERROR_HTTP_STATUS: Readonly<Record<DomainErrorCode, number>> = {
  invalid_input: 422,
  not_allowed: 403,
  not_verified: 403,
  not_found: 404,
  conflict: 409,
  unavailable: 503,
};

export class DomainError extends Error {
  override readonly name = 'DomainError';
  readonly code: DomainErrorCode;

  /**
   * `message` is read by the model on a call and by developers on the API, so it says what to do
   * next in plain words, and never holds personal data the caller isn't allowed to hear.
   */
  constructor(code: DomainErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.code = code;
  }
}

export function isDomainError(error: unknown): error is DomainError {
  return error instanceof DomainError;
}
