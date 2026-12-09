// The OpenAI text model's settings (AGENTS.md rule 4), for the roles that run LLM jobs: the runner
// (call summaries, translations) and the edge. Never the parser (7.7). The key is not here: it comes
// from the credentials, the organization's own or the operator's default `OPENAI_API_KEY`, which
// W1-CRED owns (7.5; contracts Q17). Both settings are optional, so every role starts without them.

import { defineEnv } from '@devresponse/voice-core';
import { z } from 'zod';
import { OPENAI_DEFAULT_TEXT_MODEL } from './model.ts';

export const env = defineEnv({
  roles: ['edge', 'runner'],
  vars: {
    /** The model LLM jobs run on (QUESTIONS.md Q2). Default `gpt-6-luna`. */
    OPENAI_TEXT_MODEL: z
      .string()
      .regex(/^[\w.:-]{1,128}$/, 'an OpenAI model ID, such as gpt-6-luna')
      .optional()
      .transform((model) => model ?? OPENAI_DEFAULT_TEXT_MODEL),
    /**
     * The reasoning effort sent with each request: `none` (the default) for short jobs, or `omit` for
     * a model that takes no reasoning setting (QUESTIONS.md Q3).
     */
    OPENAI_TEXT_REASONING_EFFORT: z
      .enum(['none', 'low', 'medium', 'high', 'omit'])
      .optional()
      .transform((effort) => effort ?? 'none'),
  },
});
