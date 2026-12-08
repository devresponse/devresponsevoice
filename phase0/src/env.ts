// The environment variables the phase 0 scripts read (AGENTS.md rule 4). No script holds a secret:
// each value comes from the shell or from phase0/.env.local, which git ignores.

import { existsSync, readFileSync } from 'node:fs';
import { z } from 'zod';

const e164 = z.string().regex(/^\+[1-9][0-9]{7,14}$/, 'a phone number in E.164, such as +14155550100');
/** The shortest secret taken. A shorter one cannot be told from ordinary text, so it could not be removed from what a run writes. */
export const MIN_SECRET_LENGTH = 8;
const secret = z
  .string()
  .min(
    MIN_SECRET_LENGTH,
    `${MIN_SECRET_LENGTH} or more characters: a shorter secret cannot be removed safely from what a run writes`,
  );

export const EnvSchema = z.object({
  P0_PUBLIC_URL: z.string().regex(/^https:\/\/[^/\s]+$/, 'an https origin without a trailing slash'),
  P0_PORT: z.coerce.number().int().min(1).max(65_535).default(8787),
  OPENAI_API_KEY: secret,
  OPENAI_PROJECT_ID: z.string().regex(/^proj_[A-Za-z0-9]+$/, 'an OpenAI project ID, which starts with proj_'),
  OPENAI_WEBHOOK_SECRET: secret,
  TWILIO_ACCOUNT_SID: z.string().regex(/^AC[0-9a-f]{32}$/, 'a Twilio account SID, which starts with AC'),
  TWILIO_API_KEY_SID: z.string().regex(/^SK[0-9a-f]{32}$/, 'a Twilio API key SID, which starts with SK'),
  TWILIO_API_KEY_SECRET: secret,
  TWILIO_AUTH_TOKEN: secret,
  P0_TWILIO_NUMBER: e164,
  P0_CALLEE_NUMBER: e164,
  P0_SECOND_NUMBER: e164,
  P0_VERIFIED_CALLER_ID: e164,
  P0_TRUNK_USERNAME: z.string().regex(/^[A-Za-z0-9_.-]{4,64}$/, '4 to 64 letters, digits, dots, dashes or underscores'),
  P0_TRUNK_PASSWORD: z
    .string()
    .min(12, '12 or more characters')
    .regex(/[a-z]/, 'a lower-case letter')
    .regex(/[A-Z]/, 'an upper-case letter')
    .regex(/[0-9]/, 'a digit'),
  P0_TRUNK_SID: z.string().regex(/^TK[0-9a-f]{32}$/, 'a Twilio trunk SID, which starts with TK'),
  P0_TRUNK_DOMAIN: z.string().regex(
    // Also the localized form Twilio documents, such as name.pstn.ashburn.twilio.com.
    /^[a-z0-9-]+(\.[a-z0-9-]+)*\.pstn(\.[a-z0-9-]+)?\.twilio\.com$/,
    'a domain ending in pstn.twilio.com',
  ),
  P0_KEEP_TRANSCRIPTS: z.enum(['', '0', '1']).default(''),
});
export type Env = z.infer<typeof EnvSchema>;
export type EnvName = keyof Env;

/** The variables whose values must never reach a recording or the terminal. */
export const SECRET_NAMES: readonly EnvName[] = [
  'OPENAI_API_KEY',
  'OPENAI_WEBHOOK_SECRET',
  'TWILIO_API_KEY_SECRET',
  'TWILIO_AUTH_TOKEN',
  'P0_TRUNK_PASSWORD',
];

/** Reads `KEY=value` lines; `#` starts a comment line; quotes around a value are dropped. */
export function parseEnvFile(content: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of content.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    const quote = value[0];
    if (value.length >= 2 && (quote === '"' || quote === "'") && value.endsWith(quote)) value = value.slice(1, -1);
    out[key] = value;
  }
  return out;
}

/** The shell's variables over the file's; empty values count as not set. */
export function readRawEnv(
  file: string,
  shell: Record<string, string | undefined> = process.env,
): Record<string, string> {
  const fromFile = existsSync(file) ? parseEnvFile(readFileSync(file, 'utf8')) : {};
  const out: Record<string, string> = {};
  for (const name of Object.keys(EnvSchema.shape)) {
    const value = shell[name] ?? fromFile[name];
    if (value !== undefined && value !== '') out[name] = value;
  }
  return out;
}

export class EnvError extends Error {}

/**
 * Checks the named variables and returns them. The error names each one that is missing or malformed
 * and never prints a value. Whatever was named, a secret that is set and shorter than
 * MIN_SECRET_LENGTH is refused too.
 */
export function requireEnv<K extends EnvName>(raw: Record<string, string>, names: readonly K[]): Pick<Env, K> {
  const out: Record<string, unknown> = {};
  const problems: string[] = [];
  for (const name of names) {
    const parsed = EnvSchema.shape[name].safeParse(raw[name]);
    if (parsed.success) out[name] = parsed.data;
    else
      problems.push(
        raw[name] === undefined ? `  ${name}: not set` : `  ${name}: must be ${parsed.error.issues[0]?.message}`,
      );
  }
  // A secret the check does not name is still handed to the redactor and the recorder, so it is held
  // to the same length.
  for (const name of SECRET_NAMES) {
    const value = raw[name];
    if (value !== undefined && value.length < MIN_SECRET_LENGTH && !(names as readonly EnvName[]).includes(name))
      problems.push(
        `  ${name}: must be ${MIN_SECRET_LENGTH} or more characters: a shorter secret cannot be removed safely from what a run writes`,
      );
  }
  if (problems.length > 0) throw new EnvError(`Set these in phase0/.env.local or the shell:\n${problems.join('\n')}`);
  return out as Pick<Env, K>;
}
