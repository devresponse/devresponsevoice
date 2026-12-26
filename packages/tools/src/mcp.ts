// The call's tools as an MCP server over Streamable HTTP (design 10.3; the W1-TOOLS card: "a new
// server and transport per request"), served by the API kit's `serveMcp`.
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
import { Server } from '@modelcontextprotocol/server';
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
