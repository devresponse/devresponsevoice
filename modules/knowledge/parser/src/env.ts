// The parser's settings (AGENTS.md rule 4). Only the clients need one: the parser's private URL, read
// by the edge and the runner, and optional, so a role without it answers `check()` and every call
// with a VendorError `unavailable` (W1-PARSE brief, "Settings"). The `parser` role declares nothing:
// it holds no secret (7.7 "Where"; test/env.test.ts).

import { defineEnv, urlVar } from '@devresponse/voice-core';

export const env = defineEnv({
  roles: ['edge', 'runner'],
  vars: {
    /** The parser service's private URL, such as `http://parser.railway.internal:8080`. */
    PARSER_URL: urlVar(['http:', 'https:']).optional(),
  },
});

/** The `local` clients' settings from the environment. */
export function parserClientSettingsFromEnv(): { url: string | null } {
  return { url: env.read().PARSER_URL ?? null };
}
