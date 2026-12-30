// RFC 9457 problem details (design 10.4 "Errors"), the one shape every API error takes. A domain
// service refuses with a DomainError (contracts src/domains/errors.ts), whose code maps to an HTTP
// status; input that fails its schema is a 422 with one entry per field; anything else is a 500 that
// says nothing about the cause, which goes to the log instead.

import {
  DOMAIN_ERROR_HTTP_STATUS,
  type DomainErrorCode,
  isDomainError,
  isPlanRequiredError,
  type PlanRequiredDetails,
} from '@devresponse/voice-contracts';
import { z } from 'zod';

export const PROBLEM_CONTENT_TYPE = 'application/problem+json';

/**
 * A problem's `type`: a URN per code, so a client keys on it without Voice publishing a page per
 * error (QUESTIONS.md Q2). The same code is also in the `code` member, for clients that read that.
 */
export function problemType(code: string): string {
  return `urn:devresponse:voice:problem:${code}`;
}

/** Codes beyond the domain codes that the API itself answers with. */
export const API_PROBLEM_CODES = [
  'unauthorized',
  'rate_limited',
  'precondition_failed',
  'payload_too_large',
  'not_implemented',
  'internal_error',
  'not_callable',
  'plan_required',
] as const;
export type ApiProblemCode = (typeof API_PROBLEM_CODES)[number];
export type ProblemCode = DomainErrorCode | ApiProblemCode;

const API_PROBLEM_HTTP_STATUS: Readonly<Record<ApiProblemCode, number>> = {
  unauthorized: 401,
  rate_limited: 429,
  precondition_failed: 412,
  payload_too_large: 413,
  not_implemented: 501,
  internal_error: 500,
  not_callable: 422,
  plan_required: 403,
};

const TITLES: Readonly<Record<ProblemCode, string>> = {
  invalid_input: 'The request has invalid input',
  not_allowed: 'Not allowed',
  not_verified: 'The caller is not verified',
  not_found: 'Not found',
  conflict: 'Conflict',
  unavailable: 'Temporarily unavailable',
  unauthorized: 'Not signed in',
  rate_limited: 'Too many requests',
  precondition_failed: 'The resource changed',
  payload_too_large: 'The request is too large',
  not_implemented: 'Not implemented yet',
  internal_error: 'Something went wrong on our side',
  not_callable: 'The number may not be called',
  plan_required: 'Not in this plan',
};

/** The HTTP status of a code. */
export function problemStatus(code: ProblemCode): number {
  return code in DOMAIN_ERROR_HTTP_STATUS
    ? DOMAIN_ERROR_HTTP_STATUS[code as DomainErrorCode]
    : API_PROBLEM_HTTP_STATUS[code as ApiProblemCode];
}

/** One field that failed validation, by JSON Pointer into the request (RFC 6901). */
export const ProblemFieldErrorSchema = z.strictObject({
  pointer: z.string(),
  detail: z.string(),
});
export type ProblemFieldError = z.infer<typeof ProblemFieldErrorSchema>;

/** The body of every API error (RFC 9457), with Voice's extension members beside the standard ones. */
export const ProblemSchema = z.object({
  type: z.string(),
  title: z.string(),
  status: z.number().int().min(400).max(599),
  detail: z.string().optional(),
  instance: z.string().optional(),
  /** The stable code clients key on: a domain code (tools.ts) or one of API_PROBLEM_CODES. */
  code: z.string(),
  /** Present on a 422 from input validation: each field and what is wrong with it. */
  errors: z.array(ProblemFieldErrorSchema).optional(),
  /**
   * Present on a 422 `not_callable` (design 10.4 `POST /v1/call-tasks`): why the number may not be
   * called, a reason of the rules engine such as `do_not_call` (contracts `MayCallStandingReasonSchema`).
   */
  reason: z.string().optional(),
  /**
   * Present on a 403 `plan_required` (docs/design/billing-design.md, section 3): the feature the
   * organization's tier lacks, or the limit it has reached, and the lowest tier on sale that has it
   * (null when none is).
   */
  feature: z.string().optional(),
  limit: z.string().optional(),
  plan: z.object({ key: z.string(), name: z.string() }).nullable().optional(),
});
export type Problem = z.infer<typeof ProblemSchema>;

export function problem(
  code: ProblemCode,
  options: {
    detail?: string;
    instance?: string;
    errors?: ProblemFieldError[];
    reason?: string;
    planRequired?: PlanRequiredDetails;
  } = {},
): Problem {
  const wanted = options.planRequired;
  return {
    type: problemType(code),
    title: TITLES[code],
    status: problemStatus(code),
    code,
    ...(options.detail === undefined ? {} : { detail: options.detail }),
    ...(options.instance === undefined ? {} : { instance: options.instance }),
    ...(options.errors === undefined ? {} : { errors: options.errors }),
    ...(options.reason === undefined ? {} : { reason: options.reason }),
    ...(wanted === undefined
      ? {}
      : {
          ...(wanted.feature === null ? {} : { feature: wanted.feature }),
          ...(wanted.limit === null ? {} : { limit: wanted.limit }),
          plan: wanted.plan,
        }),
  };
}

/** A JSON Pointer to a Zod issue's path (RFC 6901 escaping). */
export function jsonPointer(path: ReadonlyArray<PropertyKey>): string {
  return path.map((part) => `/${String(part).replaceAll('~', '~0').replaceAll('/', '~1')}`).join('');
}

/**
 * The problem for any error: a DomainError keeps its code and message, which are written for the
 * caller; a ZodError is a 422 listing each field; anything else is a 500 whose detail never repeats
 * the error, because its message may hold anything. Log the error itself before answering.
 */
export function problemFromError(error: unknown, options: { instance?: string } = {}): Problem {
  if (isPlanRequiredError(error)) {
    return problem('plan_required', { detail: error.message, planRequired: error.details, ...options });
  }
  if (isDomainError(error)) return problem(error.code, { detail: error.message, ...options });
  if (error instanceof z.ZodError) {
    return problem('invalid_input', {
      ...options,
      detail: 'Some fields are invalid. Each one is listed in errors.',
      errors: error.issues.map((issue) => ({ pointer: jsonPointer(issue.path), detail: issue.message })),
    });
  }
  return problem('internal_error', options);
}

/** A web-standard Response carrying the problem, for Hono handlers and anything else. */
export function problemResponse(body: Problem, headers?: ConstructorParameters<typeof Headers>[0]): Response {
  const all = new Headers(headers);
  all.set('content-type', PROBLEM_CONTENT_TYPE);
  return new Response(JSON.stringify(body), { status: body.status, headers: all });
}
