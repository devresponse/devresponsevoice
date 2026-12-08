// RFC 9457 problem+json, the one error format of /v1 and /v1/ops (10.4 "Errors"). F2 builds the
// shared problem helpers in @devresponse/voice-core; until it merges, the API keeps its own small
// ones here, behind these few functions, so the swap touches this file only (brief F4, "Notes").

import { DOMAIN_ERROR_HTTP_STATUS, type DomainErrorCode, isDomainError } from '@devresponse/voice-contracts';
import { z } from '@hono/zod-openapi';
import type { Context } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';

/** The media type every error answers with (RFC 9457 3). */
export const PROBLEM_CONTENT_TYPE = 'application/problem+json';

/** Where the `type` URIs of Voice's own problems live. Never dereferenced by clients. */
export const PROBLEM_TYPE_BASE = 'https://voice.devresponse.com/problems/';

/** One field that failed validation, by its JSON path, such as `body.contact_id`. */
export const ProblemFieldErrorSchema = z
  .object({
    path: z
      .string()
      .describe('Where the value is: body, query, params or headers, then the field path, dot-separated.'),
    message: z.string(),
  })
  .meta({ id: 'ProblemFieldError' });

/** RFC 9457 problem details, with Voice's own `code` and field errors (10.9 "Forms"). */
export const ProblemSchema = z
  .object({
    type: z.string().describe('A URI naming the kind of problem; `about:blank` when the status says it all.'),
    title: z.string(),
    status: z.number().int().min(400).max(599),
    detail: z.string().optional(),
    instance: z.string().optional(),
    code: z.string().optional().describe('A stable snake_case code, such as `invalid_input` or `rate_limited`.'),
    errors: z.array(ProblemFieldErrorSchema).optional().describe('Each field that failed validation.'),
  })
  .meta({ id: 'Problem' });
export type Problem = z.infer<typeof ProblemSchema>;

/** A problem a handler or a middleware throws; the app's error handler answers it as problem+json. */
export class ApiProblem extends Error {
  readonly status: number;
  readonly code: string;
  readonly title: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly errors: Problem['errors'];

  constructor(
    status: number,
    code: string,
    title: string,
    options: { detail?: string; headers?: Record<string, string>; errors?: Problem['errors'] } = {},
  ) {
    super(options.detail ?? title);
    this.name = 'ApiProblem';
    this.status = status;
    this.code = code;
    this.title = title;
    this.headers = options.headers ?? {};
    this.errors = options.errors;
  }

  toProblem(instance?: string): Problem {
    return {
      type: `${PROBLEM_TYPE_BASE}${this.code.replaceAll('_', '-')}`,
      title: this.title,
      status: this.status,
      ...(this.message !== this.title ? { detail: this.message } : {}),
      ...(instance === undefined ? {} : { instance }),
      code: this.code,
      ...(this.errors === undefined ? {} : { errors: this.errors }),
    };
  }
}

/** The titles of the domain error codes, which the API answers with their status (contracts errors.ts). */
const DOMAIN_ERROR_TITLES: Readonly<Record<DomainErrorCode, string>> = {
  invalid_input: 'Invalid input',
  not_allowed: 'Not allowed',
  not_verified: 'Not verified',
  not_found: 'Not found',
  conflict: 'Conflict',
  unavailable: 'Unavailable',
};

/** Turns anything thrown into the problem to answer; null for an error nobody can act on (a 500). */
export function problemFor(error: unknown): ApiProblem | null {
  if (error instanceof ApiProblem) return error;
  if (isDomainError(error)) {
    return new ApiProblem(DOMAIN_ERROR_HTTP_STATUS[error.code], error.code, DOMAIN_ERROR_TITLES[error.code], {
      detail: error.message,
    });
  }
  return null;
}

/** Writes a problem response, with the problem's own headers. */
export function problemResponse(c: Context, problem: ApiProblem): Response {
  for (const [name, value] of Object.entries(problem.headers)) c.header(name, value);
  c.header('content-type', PROBLEM_CONTENT_TYPE);
  return c.body(JSON.stringify(problem.toProblem(c.req.path)), problem.status as ContentfulStatusCode);
}

/** The answer to an error nobody can act on. Says nothing about the cause, which goes to the log. */
export function internalErrorResponse(c: Context): Response {
  return problemResponse(c, new ApiProblem(500, 'internal_error', 'Internal server error'));
}

/** Field errors from a Zod validation failure, as `ProblemFieldError`s under the request part. */
export function fieldErrors(part: string, error: z.ZodError): NonNullable<Problem['errors']> {
  return error.issues.map((issue) => ({
    path: [part, ...issue.path.map(String)].join('.'),
    message: issue.message,
  }));
}
