// Client delegation (10.2: "the runner answers each `session.delegation.created` with
// `session.commentary.append`"), behind RUNNER_CLIENT_DELEGATION, off until phase 0 decides (20.1 row
// 10). The engine asks a question; the runner answers it with the `llm.jobs` model from the call's
// recent transcript, running at most MAX_TOOL_ROUNDS tools through the ToolDispatcher, which applies
// the catalog's gates as for the engine's own tool calls (10.3), and only tools the call was offered
// (delegationTools). QUESTIONS.md Q14.

import { domain, type Services } from '@devresponse/voice-api-kit';
import { type CallContext, TOOL_NAMES, TOOLS, type ToolName } from '@devresponse/voice-contracts';
import { z } from 'zod';

export const MAX_TOOL_ROUNDS = 2;

/** What the runner answers when it can't answer: the model then falls back on a message (IN-4). */
export const NO_ANSWER = "I can't answer that right now. Offer to take a message.";

/** Tools that steer the call itself: only the engine's model runs them, never a delegated answer. */
const CALL_CONTROL: ReadonlySet<ToolName> = new Set<ToolName>(['transferCall', 'endCall', 'setTaskOutcome']);

/**
 * The tools a delegated answer may run (QUESTIONS.md Q14): only tools the call's token offers, read
 * from the catalog's availability as call setup reads it (10.3; 6.3), less the call-control tools. On
 * an outbound call the runner doesn't read the task, so the tools that depend on it (`reschedule_tasks`,
 * `if_allowed`) are left out.
 */
export function delegationTools(direction: CallContext['direction']): ToolName[] {
  return TOOL_NAMES.filter((name) => {
    if (CALL_CONTROL.has(name)) return false;
    const definition = TOOLS[name];
    if (direction === 'inbound') return definition.inbound !== 'no';
    return definition.outbound === 'yes' || definition.outbound === 'subject_only';
  });
}

function stepSchema(tools: ToolName[]) {
  return z.union([
    z.object({ answer: z.string().min(1) }),
    z.object({
      tool: z.enum(tools as [ToolName, ...ToolName[]]),
      input: z.record(z.string(), z.unknown()).default({}),
    }),
  ]);
}

export async function answerQuestion(
  services: Services,
  ctx: CallContext,
  transcript: ReadonlyArray<{ who: 'caller' | 'agent'; text: string }>,
  question: string,
): Promise<string> {
  const lines = transcript.map((turn) => `${turn.who === 'agent' ? 'Agent' : 'Caller'}: ${turn.text}`);
  const results: string[] = [];
  const tools = delegationTools(ctx.direction);
  const StepSchema = stepSchema(tools);
  try {
    for (let round = 0; round <= MAX_TOOL_ROUNDS; round++) {
      const raw = await domain(services, 'failover').withFailover(
        'llm.jobs',
        (model) =>
          model.complete({
            purpose: 'call.delegation',
            system: [
              "You answer questions for an organization's phone agent during a live call.",
              `Answer with one JSON object: {"answer": "..."} with what the agent should say, or {"tool": name, "input": {...}} to run one of these tools first: ${tools.join(', ')}.`,
              round === MAX_TOOL_ROUNDS ? 'No more tools may run: answer now.' : '',
            ].join(' '),
            prompt: [
              `Transcript so far:\n${lines.join('\n')}`,
              results.length > 0 ? `Tool results:\n${results.join('\n')}` : '',
              `Question: ${question}`,
            ].join('\n\n'),
            maxOutputTokens: 400,
            temperature: 0,
            format: 'json',
            timeoutMs: 8_000,
          }),
        { orgId: ctx.orgId },
      );
      const step = StepSchema.safeParse(JSON.parse(raw));
      if (!step.success) return NO_ANSWER;
      if ('answer' in step.data) return step.data.answer;
      if (round === MAX_TOOL_ROUNDS) return NO_ANSWER;
      const result = await domain(services, 'toolDispatcher').call(ctx, step.data.tool, step.data.input);
      results.push(`${step.data.tool}: ${JSON.stringify(result.ok ? result.output : result.error)}`);
    }
  } catch {
    return NO_ANSWER;
  }
  return NO_ANSWER;
}
