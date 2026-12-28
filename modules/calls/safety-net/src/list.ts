// The safety net's list (docs/briefs/W1-SAFE.md "The list"; QUESTIONS.md Q26, Q27): what the Function
// did, one Sync list item per call it took and one per recording that completed. The import job reads
// it; no item holds a URL Voice would follow (the import fetches a recording by its SID).

import { E164Schema, TimestampSchema } from '@devresponse/voice-contracts';
import { z } from 'zod';
import { SafetyNetModeSchema } from './map.ts';

/** A call the Function took. `outcome` is what it did first; `fallback` is the bilingual voicemail. */
export const SafetyNetCallItemSchema = z.object({
  kind: z.literal('call'),
  callSid: z.string().nullable(),
  to: E164Schema.nullable(),
  /** The caller's number; null when withheld or not E.164. Never logged. */
  from: E164Schema.nullable(),
  at: TimestampSchema,
  /** The mode the map gave, or null for a number it didn't give. */
  mode: SafetyNetModeSchema.nullable(),
  outcome: z.enum(['forward', 'voicemail', 'message', 'fallback']),
  reason: z.enum(['mapped', 'not_in_map', 'map_unreadable', 'forward_loop']),
});
export type SafetyNetCallItem = z.infer<typeof SafetyNetCallItemSchema>;

/** A recording that completed, from Twilio's recording status callback. */
export const SafetyNetRecordingItemSchema = z.object({
  kind: z.literal('recording'),
  callSid: z.string().nullable(),
  to: E164Schema.nullable(),
  from: E164Schema.nullable(),
  recordingSid: z.string().min(1),
  durationSeconds: z.number().int().min(0).nullable(),
  /** When Twilio started recording: the message's time. */
  at: TimestampSchema,
});
export type SafetyNetRecordingItem = z.infer<typeof SafetyNetRecordingItemSchema>;

export const SafetyNetListItemSchema = z.discriminatedUnion('kind', [
  SafetyNetCallItemSchema,
  SafetyNetRecordingItemSchema,
]);
export type SafetyNetListItem = z.infer<typeof SafetyNetListItemSchema>;
