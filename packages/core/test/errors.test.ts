import { DOMAIN_ERROR_HTTP_STATUS, DomainError } from '@devresponse/voice-contracts';
import { describe, expect, it } from '@devresponse/voice-testing';
import { z } from 'zod';
import {
  jsonPointer,
  PROBLEM_CONTENT_TYPE,
  ProblemSchema,
  problem,
  problemFromError,
  problemResponse,
  problemType,
} from '../src/errors.ts';

describe('problem+json (RFC 9457, design 10.4)', () => {
  it('maps every domain code to its status', () => {
    for (const [code, status] of Object.entries(DOMAIN_ERROR_HTTP_STATUS)) {
      const body = problemFromError(new DomainError(code as keyof typeof DOMAIN_ERROR_HTTP_STATUS, 'say why'));
      expect(body).toMatchObject({ status, code, type: problemType(code), detail: 'say why' });
      expect(ProblemSchema.safeParse(body).success).toBe(true);
    }
  });

  it('lists each invalid field of a ZodError as a 422', () => {
    const result = z.object({ name: z.string(), items: z.array(z.object({ 'a/b': z.number() })) }).safeParse({
      name: 1,
      items: [{ 'a/b': 'x' }],
    });
    if (result.success) throw new Error('expected a failure');
    const body = problemFromError(result.error);
    expect(body.status).toBe(422);
    expect(body.code).toBe('invalid_input');
    expect(body.errors?.map((e) => e.pointer)).toEqual(['/name', '/items/0/a~1b']);
  });

  it('never repeats an unknown error', () => {
    const body = problemFromError(new Error('password=hunter2 in the connection string'), { instance: '/v1/calls' });
    expect(body).toEqual({
      type: problemType('internal_error'),
      title: 'Something went wrong on our side',
      status: 500,
      code: 'internal_error',
      instance: '/v1/calls',
    });
  });

  it('answers with the problem content type', async () => {
    const response = problemResponse(problem('rate_limited'), { 'retry-after': '3' });
    expect(response.status).toBe(429);
    expect(response.headers.get('content-type')).toBe(PROBLEM_CONTENT_TYPE);
    expect(response.headers.get('retry-after')).toBe('3');
    expect(await response.json()).toMatchObject({ code: 'rate_limited', status: 429 });
  });

  it('answers a number that may not be called as a 422 with its reason (10.4 POST /v1/call-tasks)', () => {
    const body = problem('not_callable', { reason: 'do_not_call' });
    expect(body).toEqual({
      type: problemType('not_callable'),
      title: 'The number may not be called',
      status: 422,
      code: 'not_callable',
      reason: 'do_not_call',
    });
    expect(ProblemSchema.safeParse(body).success).toBe(true);
    expect('reason' in problem('conflict')).toBe(false);
  });

  it('escapes JSON Pointer segments', () => {
    expect(jsonPointer(['a~b', 'c/d', 0])).toBe('/a~0b/c~1d/0');
    expect(jsonPointer([])).toBe('');
  });
});
