// The GPT-Live session a SessionPlan becomes (9.1 step 4, 10.2), for `accept` and for `POST
// /v1/live/sessions` (Out-A). Field names follow OpenAI's reference for creating a Live session.

import type { SessionPlan } from '@devresponse/voice-contracts';

/** The model 10.2 names. OpenAI's reference takes `gpt-live-1` and `gpt-live-1.1`. */
export const DEFAULT_LIVE_MODEL = 'gpt-live-1.1';
/** The Responses model 10.2 names for Responses delegation. */
export const DEFAULT_RESPONSES_MODEL = 'gpt-6-luna';
/** The label our MCP tool server goes by in the session (10.2). */
export const MCP_SERVER_LABEL = 'devresponse';

export interface SessionModels {
  live: string;
  responses: string;
}

/** The edge's origin without trailing slashes, trimmed with a loop (a regex on a request path is a CodeQL alert). */
export function trimSlashes(url: string): string {
  let end = url.length;
  while (end > 0 && url[end - 1] === '/') end -= 1;
  return url.slice(0, end);
}

/**
 * What the agent says first, as GPT-Live is told to say it (10.2: "Start the conversation now: say
 * exactly …"). On an inbound call the platform's notice comes first, so the caller hears that it is
 * an AI and that the call is recorded before the organization's own words (IN-1; QUESTIONS.md Q2).
 * A recorded greeting's clip is not played here: the text, which a recorded greeting always has, is
 * said instead (Q3).
 */
export function openingWords(plan: SessionPlan): string {
  const { notice, text } = plan.greeting;
  return notice === null ? text.trim() : `${notice.trim()} ${text.trim()}`;
}

/**
 * The instructions as sent: the plan's, then, on an inbound call, the rule that the notice is said
 * first and word for word, so the model holds it even when the caller speaks before it (IN-1; Q2).
 */
export function sessionInstructions(plan: SessionPlan): string {
  if (plan.greeting.notice === null) return plan.instructions;
  return (
    `${plan.instructions}\n\n` +
    `Before anything else on this call, say exactly: "${plan.greeting.notice.trim()}" ` +
    'Never skip, shorten or reword it, even if the caller speaks first.'
  );
}

/** The session object of `accept` and of `POST /v1/live/sessions` (10.2). */
export function sessionConfig(plan: SessionPlan, models: SessionModels): Record<string, unknown> {
  const delegation =
    plan.delegation === 'client'
      ? { type: 'client' }
      : {
          type: 'responses',
          responses: {
            model: models.responses,
            tools: [
              {
                type: 'mcp',
                server_label: MCP_SERVER_LABEL,
                server_url: `${trimSlashes(plan.tools.edgeUrl)}/mcp`,
                authorization: plan.tools.callToken,
                allowed_tools: [...plan.tools.allowedTools],
                require_approval: 'never',
              },
            ],
          },
        };
  return {
    type: 'live',
    model: models.live,
    instructions: sessionInstructions(plan),
    input: [
      {
        role: 'developer',
        content: [{ type: 'input_text', text: `Start the conversation now: say exactly "${openingWords(plan)}"` }],
      },
    ],
    audio: { output: { voice: plan.voice } },
    // 10.2: false unless the flag of 20.1 row 10 says otherwise (Q198).
    store: plan.vendorStoresConversation,
    delegation,
  };
}
