// W1-TOOLS's routes (design 10.3), with the catalog's own route objects (packages/api-kit README,
// "Webhooks and tools"). `callTokenAuth` has checked the call token before a handler runs; each
// handler then refuses a token whose call has ended (401) and a tool the token doesn't name (403),
// and answers through the one ToolDispatcher the server wired (`domain(services, 'toolDispatcher')`),
// which the runner's client delegation uses too.

import {
  calledTools,
  callRouteMeta,
  callToken,
  createRouter,
  domain,
  mcpTools,
  runTool,
  serveMcp,
  services,
} from '@devresponse/voice-api-kit';
import { httpAnswer } from './answers.ts';
import { requestCallContext, tokenAllows, toolNotAllowed } from './call-context.ts';
import { readToolInput } from './input.ts';
import { createCallMcpServer } from './mcp.ts';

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

/** The body limit the catalog gives /mcp, which the app already applied: the SDK reads no more. */
const MCP_BODY_LIMIT_BYTES = callRouteMeta(mcpTools)?.bodyLimitBytes ?? 1_000_000;

// POST /mcp: the call's tools as an MCP server, a new server and transport per request (mcp.ts).
routes.openapi(mcpTools, async (c) => {
  const s = services(c);
  const logger = s.logger.child({ component: 'tools' });
  const claims = callToken(c);
  const ctx = await requestCallContext(c, logger);
  const text = await c.req.raw.text();
  let parsedBody: unknown;
  try {
    parsedBody = JSON.parse(text) as unknown;
  } catch {
    parsedBody = undefined;
  }
  if (calledTools(parsedBody).some((name) => !tokenAllows(claims, name))) throw toolNotAllowed();
  const dispatcher = domain(s, 'toolDispatcher');
  // The body was read here, so the SDK gets it parsed, or, when it isn't JSON, a copy of the bytes
  // to answer its own parse error with.
  const request =
    parsedBody === undefined
      ? new Request(c.req.raw.url, { method: 'POST', headers: c.req.raw.headers, body: text })
      : c.req.raw;
  return serveMcp({
    request,
    parsedBody,
    maxRequestBodySize: MCP_BODY_LIMIT_BYTES,
    server: () => createCallMcpServer(ctx, claims, dispatcher),
  });
});
