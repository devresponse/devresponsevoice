// RFC 9457 problem+json, the one error format of /v1 and /v1/ops (10.4 "Errors"). The shape, the
// codes, their statuses and titles all come from @devresponse/voice-core (core QUESTIONS.md Q2); the
// API adds only `ApiProblem`, the throwable that middleware and handlers raise with a core code, and
// the Hono glue that answers it.

import { isDomainError, isPlanRequiredError, type PlanRequiredDetails } from '@devresponse/voice-contracts';
import {
  ProblemFieldErrorSchema as CoreProblemFieldErrorSchema,
  ProblemSchema as CoreProblemSchema,
  jsonPointer,
  type Problem,
  type ProblemCode,
  type ProblemFieldError,
  problem,
  problemStatus,
  problemResponse as webProblemResponse,
} from '@devresponse/voice-core';
import { isDatabaseBusy } from '@devresponse/voice-db';
import type { Context } from 'hono';
import type { z } from 'zod';

export { PROBLEM_CONTENT_TYPE, type Problem, type ProblemCode, type ProblemFieldError } from '@devresponse/voice-core';

/** Core's field error, named for the OpenAPI document. */
export const ProblemFieldErrorSchema = CoreProblemFieldErrorSchema.meta({ id: 'ProblemFieldError' });

/** Core's problem shape, named for the OpenAPI document. */
export const ProblemSchema = CoreProblemSchema.meta({ id: 'Problem' });

/**
 * A problem a middleware or a handler throws, with a core code; the app's error handler answers it
 * as problem+json, with its headers.
 */
export class ApiProblem extends Error {
  readonly code: ProblemCode;
  readonly status: number;
  readonly detail: string | undefined;
  readonly headers: Readonly<Record<string, string>>;
  readonly errors: ProblemFieldError[] | undefined;
  /** `not_callable`'s reason (core ProblemSchema `reason`). */
  readonly reason: string | undefined;
  /** What `plan_required` is about, and the tier that has it. */
  readonly planRequired: PlanRequiredDetails | undefined;

  constructor(
    code: ProblemCode,
    options: {
      detail?: string;
      headers?: Record<string, string>;
      errors?: ProblemFieldError[];
      reason?: string;
      planRequired?: PlanRequiredDetails;
    } = {},
  ) {
    super(options.detail ?? code);
    this.name = 'ApiProblem';
    this.code = code;
    this.status = problemStatus(code);
    this.detail = options.detail;
    this.headers = options.headers ?? {};
    this.errors = options.errors;
    this.reason = options.reason;
    this.planRequired = options.planRequired;
  }

  toProblem(instance?: string): Problem {
    return problem(this.code, {
      ...(this.detail === undefined ? {} : { detail: this.detail }),
      ...(instance === undefined ? {} : { instance }),
      ...(this.errors === undefined ? {} : { errors: this.errors }),
      ...(this.reason === undefined ? {} : { reason: this.reason }),
      ...(this.planRequired === undefined ? {} : { planRequired: this.planRequired }),
    });
  }
}

/** Turns anything thrown into the problem to answer; null for an error nobody can act on (a 500). */
export function problemFor(error: unknown): ApiProblem | null {
  if (error instanceof ApiProblem) return error;
  if (isPlanRequiredError(error)) {
    return new ApiProblem('plan_required', { detail: error.message, planRequired: error.details });
  }
  if (isDomainError(error)) return new ApiProblem(error.code, { detail: error.message });
  if (isDatabaseBusy(error)) {
    return new ApiProblem('unavailable', {
      detail: 'Voice is busy. Try again in a moment.',
      headers: { 'retry-after': '1' },
    });
  }
  if (isUnknownOrg(error)) {
    return new ApiProblem('not_found', { detail: 'Voice is not enabled for this organization.' });
  }
  return null;
}

/**
 * Postgres refused a row because its organization has no `orgs` row: the kit knows the organization,
 * but the operator hasn't enabled Voice for it (`PUT /v1/ops/orgs/{id}`). Every table's key is
 * named `<table>_org_id_fkey` (design 8). Any other foreign key is a fault of ours, or its route's to answer.
 */
function isUnknownOrg(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const { code, constraint } = error as { code?: unknown; constraint?: unknown };
  return code === '23503' && typeof constraint === 'string' && constraint.endsWith('_org_id_fkey');
}

/** Answers a problem, with the problem's own headers. */
export function problemResponse(c: Context, thrown: ApiProblem): Response {
  return webProblemResponse(thrown.toProblem(c.req.path), thrown.headers);
}

/** The answer to an error nobody can act on. Says nothing about the cause, which goes to the log. */
export function internalErrorResponse(c: Context): Response {
  return problemResponse(c, new ApiProblem('internal_error'));
}

/** A JSON Pointer into a request part: `/body/contact_id`, `/query/cursor`, `/headers/idempotency-key`. */
export function requestPointer(part: string, path: ReadonlyArray<PropertyKey> = []): string {
  return `${jsonPointer([part])}${jsonPointer(path)}`;
}

/** One field error under a request part. */
export function fieldError(part: string, path: ReadonlyArray<PropertyKey>, detail: string): ProblemFieldError {
  return { pointer: requestPointer(part, path), detail };
}

/** Field errors from a Zod validation failure, under the request part. */
export function fieldErrors(part: string, error: z.ZodError): ProblemFieldError[] {
  return error.issues.map((issue) => fieldError(part, issue.path, issue.message));
}
