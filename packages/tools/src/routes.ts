// W1-TOOLS's routes (design 10.3), with the catalog's own route objects (packages/api-kit README,
// "Webhooks and tools"). `callTokenAuth` has checked the call token before a handler runs; each
// handler then refuses a token whose call has ended (401) and a tool the token doesn't name (403),
// and answers through the one ToolDispatcher the server wired (`domain(services, 'toolDispatcher')`),
// which the runner's client delegation uses too.

import { callToken, createRouter, domain, runTool, services } from '@devresponse/voice-api-kit';
import { httpAnswer } from './answers.ts';
import { requestCallContext, tokenAllows, toolNotAllowed } from './call-context.ts';
import { readToolInput } from './input.ts';

export const routes = createRouter();

// POST /tools/{name}: one tool over HTTPS. The body is the tool's input (QUESTIONS.md Q3).
routes.openapi(runTool, async (c) => {
  const { name } = c.req.valid('param');
  const s = services(c);
  const logger = s.logger.child({ component: 'tools' });
  const ctx = await requestCallContext(c, logger);
  if (!tokenAllows(callToken(c), name)) throw toolNotAllowed();
  const input = await readToolInput(c.req.raw);
  const result = await domain(s, 'toolDispatcher').call(ctx, name, input);
  return c.json(httpAnswer(result), 200);
});
