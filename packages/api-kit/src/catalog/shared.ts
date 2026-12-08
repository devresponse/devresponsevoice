// Building blocks the catalog's schemas share. JSON leaving Voice uses snake_case and ISO 8601
// strings (contracts README, rule 3). Primitives come from the contracts and are never defined again
// (AGENTS.md rule 2): IDs, E.164 numbers, timestamps, local dates and times, money, languages.

import {
  E164Schema,
  IdSchema,
  LanguageTagSchema,
  LocalDateSchema,
  LocalTimeSchema,
  MoneyJsonSchema,
  TimestampSchema,
  TimeZoneSchema,
} from '@devresponse/voice-contracts';
import { z } from '@hono/zod-openapi';

export const Id = IdSchema;
export const Timestamp = TimestampSchema;
export const E164 = E164Schema;
export const LocalDate = LocalDateSchema;
export const LocalTime = LocalTimeSchema;
export const Money = MoneyJsonSchema;
export const Language = LanguageTagSchema;

/**
 * A time zone name. The contracts' `TimeZoneSchema` checks the name against the runtime's data with a
 * refinement, which JSON Schema can't express, so the document shows a string with an example.
 */
export const TimeZone = TimeZoneSchema.meta({ type: 'string', example: 'America/Toronto' });

/** `{id}` in a path. */
export const IdParams = z.object({ id: Id.meta({ param: { name: 'id', in: 'path' } }) });

/** A free-text field a person types: trimmed by the client, never empty, bounded. */
export function text(max: number) {
  return z.string().min(1).max(max);
}

/** When the API created and last changed a resource; every resource carries both. */
export const Stamps = {
  created_at: Timestamp,
  updated_at: Timestamp,
};

/** `202 Accepted` for work that continues in the background. */
export const AcceptedSchema = z
  .object({ status: z.literal('accepted') })
  .meta({ id: 'Accepted', description: 'The work was queued and continues in the background.' });
