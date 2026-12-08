// The server's own settings (AGENTS.md rule 4: `env.ts` exports a Zod schema, which the server
// discovers in every package, this one included; discovery.ts).

import { z } from 'zod';

export const EnvSchema = z.object({
  /**
   * DevResponse Kit's public origin: the `iss` of every kit token, and where its JWKS is
   * (contracts QUESTIONS.md Q61). Such as https://kit.devresponse.com.
   */
  KIT_URL: z.url(),
  /**
   * The kit ID of the operator's own organization, DevResponse's (contracts Q204; design 10.4
   * "Scopes"). The operator keys count only on a token for this organization. Unset, every token that
   * carries an operator key is refused (brief F4, request 4).
   */
  VOICE_OPERATOR_ORG_ID: z.string().min(1).max(128).optional(),
});
export type Env = z.infer<typeof EnvSchema>;
