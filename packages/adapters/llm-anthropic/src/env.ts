// Anthropic's settings (AGENTS.md rule 4), for the roles that run LLM jobs: the runner (call
// summaries, translations) and the edge, which also answers chats (21.2). Never the parser (7.7). Optional, so a role starts without
// them: Anthropic is a fallback and has no key until it is made Ready (7.4). Until the key is set,
// every call fails as `auth`, naming it (QUESTIONS.md Q2).

import { defineEnv } from '@devresponse/voice-core';
import { z } from 'zod';
import { ANTHROPIC_DEFAULT_CHAT_MODEL, ANTHROPIC_DEFAULT_TEXT_MODEL } from './model.ts';

export const env = defineEnv({
  roles: ['edge', 'runner'],
  vars: {
    /** The platform's Anthropic API key. Anthropic holds no organization keys (contracts Q17). */
    ANTHROPIC_API_KEY: z.string().optional(),
    /** The model LLM jobs run on (QUESTIONS.md Q3). Default `claude-haiku-5-5`. */
    ANTHROPIC_TEXT_MODEL: z
      .string()
      .regex(/^[\w.:-]{1,128}$/, 'an Anthropic model ID, such as claude-haiku-5-5')
      .optional()
      .transform((model) => model ?? ANTHROPIC_DEFAULT_TEXT_MODEL),
    /** The model that answers text chats while Anthropic is the active adapter (QUESTIONS.md Q9). */
    ANTHROPIC_CHAT_MODEL: z
      .string()
      .regex(/^[\w.:-]{1,128}$/, 'an Anthropic model ID, such as claude-haiku-5-5')
      .optional()
      .transform((model) => model ?? ANTHROPIC_DEFAULT_CHAT_MODEL),
  },
});
