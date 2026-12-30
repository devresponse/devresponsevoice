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
  return (
    z
      .string()
      .min(1)
      .max(max)
      // Postgres can't store it, which would be a 500.
      .refine((value) => !value.includes('\0'), 'text without the NUL character')
  );
}

/** When the API created and last changed a resource; every resource carries both. */
export const Stamps = {
  created_at: Timestamp,
  updated_at: Timestamp,
};

/** What the API counts and charges, in the unit of its name; the rest are pieces: text segments, replies, mails. */
export const UsageKindSchema = z
  .enum([
    'voice_in_seconds',
    'voice_out_seconds',
    'transfers',
    'sms',
    'sms_in',
    'ai_chat_replies',
    'ai_email_replies',
    'ai_text_replies',
    'instant_answers',
    'emails',
    'emails_received',
    'amd',
    'product_work',
  ])
  .meta({
    description:
      'Seconds of calls in and out, connected transfers, text segments sent (`sms`) and received (`sms_in`), AI replies in chats, emails and texts, chat answers given without AI, emails sent and received, answering-machine checks (`amd`), and pieces of work of another DevResponse product, such as AlloPages (`product_work`). The list may grow.',
  });

/** Who a conversation or a thread is with, for a list (`person_name`). */
export const PersonName = z.string().nullable().meta({
  description:
    "The person's name: their contact's, else the one they gave themselves, on their latest message, which nobody checked. Null when there is none.",
});

/**
 * A signed URL to one stored file, the answer to `Accept: application/json` on the routes that
 * otherwise redirect to it (10.4 "Files": a call's recording, a voicemail's recording, a knowledge
 * document's original).
 */
export const SignedUrlSchema = z
  .object({
    url: z.url().meta({ description: 'The signed URL, valid 5 minutes. Storage serves the file as an attachment.' }),
    expires_at: Timestamp.meta({
      description: 'When the URL stops working. Ask again for a new one after it, rather than keeping it.',
    }),
  })
  .meta({ id: 'SignedUrl' });

/** The description of a route that serves a stored file through a signed URL (10.4 "Files"). */
export const SIGNED_URL_DESCRIPTION =
  'Answers a 302 to a signed URL valid 5 minutes; storage serves the file as an attachment. Asked with `Accept: application/json`, it answers 200 with the URL and its expiry instead (`SignedUrl`), for a client that cannot follow the redirect with its token, such as a page that plays the file in an `<audio>` element. Both answers carry `Cache-Control: no-store`.';

/** `202 Accepted` for work that continues in the background. */
export const AcceptedSchema = z
  .object({ status: z.literal('accepted') })
  .meta({ id: 'Accepted', description: 'The work was queued and continues in the background.' });
