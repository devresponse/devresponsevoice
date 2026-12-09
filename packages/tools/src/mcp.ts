// The call's tools as an MCP server over Streamable HTTP (design 10.3; the W1-TOOLS card: "a new
// server and transport per request"). Nothing is kept between requests: no session IDs, no stream
// held open, so any edge copy answers any call. Each request gets:
// - a 2025-era request (an `initialize`, or a request without the 2026-07-28 envelope): a new
//   low-level Server on a new stateless WebStandardStreamableHTTPServerTransport that answers JSON,
//   never an event stream;
// - a 2026-07-28 request: the SDK's per-request handler (`createMcpHandler`), with a new Server from
//   the same factory, answering JSON.
// The server offers only tools: `tools/list` answers the tools the token names, each with its
// description, `inputSchema` and `outputSchema` from the contracts' schemas; `tools/call` answers
// through the ToolDispatcher, shaped by answers.ts (contracts Q25).

import {
  type CallContext,
  type CallTokenClaims,
  TOOL_NAMES,
  TOOLS,
  type ToolDefinition,
  type ToolDispatcher,
  type ToolName,
} from '@devresponse/voice-contracts';
import {
  createMcpHandler,
  isLegacyRequest,
  Server,
  WebStandardStreamableHTTPServerTransport,
} from '@modelcontextprotocol/server';
import { z } from 'zod';
import { mcpAnswer } from './answers.ts';

/** The server's name and version in `initialize` (MCP `Implementation`). */
export const MCP_SERVER_INFO = { name: 'devresponse-voice-tools', version: '1.0.0' } as const;

/** One tool as `tools/list` publishes it (MCP `Tool`). */
export interface McpToolListing {
  [key: string]: unknown;
  name: ToolName;
  description: string;
  inputSchema: { type: 'object'; [key: string]: unknown };
  outputSchema: { type: 'object'; [key: string]: unknown };
}

function objectSchema(schema: z.ZodType, io: 'input' | 'output'): { type: 'object'; [key: string]: unknown } {
  const json = z.toJSONSchema(schema, { io }) as Record<string, unknown>;
  // MCP clients read the schema itself, not a JSON Schema dialect: leave the `$schema` URI out.
  const { $schema: _dialect, ...rest } = json;
  if (rest.type !== 'object') throw new Error('a tool schema is an object (10.2)');
  return rest as { type: 'object'; [key: string]: unknown };
}

/** Every tool's listing, made once from the contracts: the same for every call. */
const LISTINGS: ReadonlyMap<ToolName, McpToolListing> = new Map(
  TOOL_NAMES.map((name) => {
    const definition: ToolDefinition = TOOLS[name];
    return [
      name,
      {
        name,
        description: definition.description,
        inputSchema: objectSchema(definition.input, 'input'),
        outputSchema: objectSchema(definition.output, 'output'),
      },
    ];
  }),
);

/** The tools a token names, in the catalog's order (10.3), as `tools/list` answers them. */
export function toolListings(tools: readonly ToolName[]): McpToolListing[] {
  const named = new Set<string>(tools);
  return TOOL_NAMES.filter((name) => named.has(name)).map((name) => LISTINGS.get(name) as McpToolListing);
}

/** A new MCP server for one request of one call: its tools, answered through the dispatcher. */
export function createCallMcpServer(ctx: CallContext, claims: CallTokenClaims, dispatcher: ToolDispatcher): Server {
  const server = new Server(MCP_SERVER_INFO, { capabilities: { tools: {} } });
  server.setRequestHandler('tools/list', async () => ({ tools: toolListings(claims.tools) }));
  server.setRequestHandler('tools/call', async (request) => {
    const { name } = request.params;
    // The route refused a tool the token doesn't name before this server was made (403); this is
    // the same check again, in case a request reaches here another way.
    const named: readonly string[] = claims.tools;
    if (!named.includes(name)) {
      return mcpAnswer({ ok: false, error: { error: { code: 'not_allowed', message: 'This tool is not allowed.' } } });
    }
    const result = await dispatcher.call(ctx, name as ToolName, request.params.arguments ?? {});
    return mcpAnswer(result);
  });
  return server;
}

/** The JSON-RPC messages of a body: one, or each of a batch. */
function messagesOf(body: unknown): unknown[] {
  return Array.isArray(body) ? body : [body];
}

/**
 * The tool names a body's `tools/call` requests ask for, so the route can refuse one the token
 * doesn't name with a 403 before any server is made (Q25).
 */
export function calledTools(body: unknown): string[] {
  const names: string[] = [];
  for (const message of messagesOf(body)) {
    if (typeof message !== 'object' || message === null) continue;
    const { method, params } = message as { method?: unknown; params?: unknown };
    if (method !== 'tools/call') continue;
    const name = typeof params === 'object' && params !== null ? (params as { name?: unknown }).name : undefined;
    names.push(typeof name === 'string' ? name : '');
  }
  return names;
}

/** What serving one MCP request takes. */
export interface ServeMcpOptions {
  /** The request, whose body has not been read when `parsedBody` is undefined. */
  request: Request;
  /** The body, already parsed by the route; undefined when it isn't JSON (the SDK answers a parse error). */
  parsedBody: unknown;
  /** The largest body the SDK reads itself, as the route's own limit. */
  maxRequestBodySize: number;
  /** A new server for this request. */
  server: () => Server;
}

/** Serves one MCP request with a new server and transport, and lets both go. */
export async function serveMcp(options: ServeMcpOptions): Promise<Response> {
  const { request, parsedBody, maxRequestBodySize } = options;
  const given = parsedBody === undefined ? {} : { parsedBody };
  const legacy = await isLegacyRequest(request, parsedBody, { maxRequestBodySize });
  if (legacy) {
    const server = options.server();
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
      maxRequestBodySize,
    });
    try {
      await server.connect(transport);
      return await transport.handleRequest(request, given);
    } finally {
      await server.close();
    }
  }
  const handler = createMcpHandler(() => options.server(), {
    legacy: 'reject',
    responseMode: 'json',
    keepAliveMs: 0,
    maxRequestBodySize,
    maxSubscriptions: 0,
  });
  try {
    return await handler.fetch(request, given);
  } finally {
    await handler.close();
  }
}
