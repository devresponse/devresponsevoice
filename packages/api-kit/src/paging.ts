// Cursor paging (10.4 "Paging": "Cursor-based"). Every list takes `cursor` and `limit` and answers
// `{ items, next_cursor }`, with `next_cursor` null on the last page: the JSON form of the contracts'
// `Page` (snake_case, contracts README rule 3). A cursor is opaque to clients: base64url JSON that
// only the route that wrote it reads back. The design gives no page size: the defaults are in
// QUESTIONS.md Q5.

import type { Page } from '@devresponse/voice-contracts';
import { z } from '@hono/zod-openapi';
import { ApiProblem, fieldError } from './problem.ts';

/** QUESTIONS.md Q5. */
export const PAGE_LIMIT_DEFAULT = 50;
/** QUESTIONS.md Q5. */
export const PAGE_LIMIT_MAX = 200;
export const CURSOR_MAX_LENGTH = 512;

/** The paging part of a list's query string. */
export const PageQuerySchema = z.object({
  cursor: z
    .string()
    .min(1)
    .max(CURSOR_MAX_LENGTH)
    .regex(/^[A-Za-z0-9_-]+$/)
    .optional()
    .meta({ description: 'The `next_cursor` of the page before; leave out for the first page.' }),
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .max(PAGE_LIMIT_MAX)
    .default(PAGE_LIMIT_DEFAULT)
    .meta({ type: 'integer', description: `At most this many items (1 to ${PAGE_LIMIT_MAX}).` }),
});
export type PageQuery = z.infer<typeof PageQuerySchema>;

/** A page of `item` in JSON, named `<name>Page` in the OpenAPI document. */
export function pageSchema<T extends z.ZodType>(item: T, name: string) {
  return z
    .object({
      items: z.array(item),
      next_cursor: z
        .string()
        .nullable()
        .meta({ description: 'Pass as `cursor` for the next page; null on the last page.' }),
    })
    .meta({ id: `${name}Page` });
}

/** The JSON of a contracts `Page`. */
export function pageJson<T>(page: Page<T>): { items: T[]; next_cursor: string | null } {
  return { items: page.items, next_cursor: page.nextCursor };
}

/** An opaque cursor for a position, such as `{ at: '2026-12-03T14:00:00Z', id: 'con_1' }`. */
export function encodeCursor(position: Record<string, string | number>): string {
  return Buffer.from(JSON.stringify({ v: 1, p: position }), 'utf8').toString('base64url');
}

/** Reads a cursor `encodeCursor` wrote; a 422 pointing at `/query/cursor` for anything else. */
export function decodeCursor(cursor: string): Record<string, string | number> {
  const invalid = new ApiProblem('invalid_input', {
    detail: 'Pass back the next_cursor of the page before, unchanged.',
    errors: [fieldError('query', ['cursor'], 'not a cursor this list wrote')],
  });
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    throw invalid;
  }
  const shape = z
    .object({ v: z.literal(1), p: z.record(z.string(), z.union([z.string(), z.number()])) })
    .safeParse(parsed);
  if (!shape.success) throw invalid;
  return shape.data.p;
}
