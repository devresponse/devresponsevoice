// The safety net's map (design 9.1; docs/briefs/QUESTIONS.md Q25): one Sync map item per number a
// Twilio account holds, keyed by its E.164, telling the Function what to do with a call to it. It holds
// only numbers, modes and languages (9.1): never the organization's name.

import { E164Schema } from '@devresponse/voice-contracts';
import { z } from 'zod';

export const SafetyNetModeSchema = z.enum(['forward', 'voicemail', 'message']);
export type SafetyNetMode = z.infer<typeof SafetyNetModeSchema>;

/** The languages the Function speaks: French for a locale starting with `fr`, else English (Q25). */
export const SafetyNetLanguageSchema = z.enum(['en', 'fr']);
export type SafetyNetLanguage = z.infer<typeof SafetyNetLanguageSchema>;

/** One map item's data, as the Function reads it (`function/safety-net.js`, `readEntry`). */
export const SafetyNetMapItemSchema = z.strictObject({
  mode: SafetyNetModeSchema,
  /** The organization's backup number; set only for `forward`. */
  backup: E164Schema.nullable(),
  language: SafetyNetLanguageSchema,
});
export type SafetyNetMapItem = z.infer<typeof SafetyNetMapItemSchema>;

export function languageOf(locale: string): SafetyNetLanguage {
  return /^fr(-|$)/i.test(locale) ? 'fr' : 'en';
}

/** The organization's settings, as `calls.org_settings` and `core.orgs` hold them (8). */
export interface OrgSafetyNetSettings {
  safety_net_mode: string;
  backup_number: string | null;
  locale: string;
}

/**
 * The map item for a number of the organization. `forward` with no backup number is `voicemail`
 * (8 `calls.org_settings.safety_net_mode`), and a mode the database shouldn't hold is `voicemail` too.
 */
export function mapItemFor(org: OrgSafetyNetSettings): SafetyNetMapItem {
  const parsed = SafetyNetModeSchema.safeParse(org.safety_net_mode);
  const backup = E164Schema.safeParse(org.backup_number);
  let mode: SafetyNetMode = parsed.success ? parsed.data : 'voicemail';
  if (mode === 'forward' && !backup.success) mode = 'voicemail';
  return { mode, backup: mode === 'forward' && backup.success ? backup.data : null, language: languageOf(org.locale) };
}
