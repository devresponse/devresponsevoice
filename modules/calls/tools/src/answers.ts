// How a tool's answer reaches the engine on each route (contracts Q25), in one place, so that phase 0
// (design 20.1 row 1) can change how an engine is answered here and nowhere else:
// - `/tools/{name}`: HTTP 200 with the output, or the `{ error: { code, message } }` object, as the
//   body, so every engine passes it to its model;
// - `/mcp`: a success is a result with the output as `structuredContent` and as JSON text; an error
//   is a result with `isError: true` and one text block holding the error object as JSON, with no
//   `structuredContent`, so a client that checks it against the published `outputSchema` doesn't
//   reject it.

import type { ToolCallResult, ToolError, ToolName, ToolOutput } from '@devresponse/voice-contracts';

/** The JSON body of `/tools/{name}`'s 200. */
export function httpAnswer<N extends ToolName>(result: ToolCallResult<N>): ToolOutput<N> | ToolError {
  return result.ok ? result.output : result.error;
}

/** An MCP `CallToolResult` (MCP schema "tools/call"), as `/mcp` answers it. */
export interface McpToolAnswer {
  [key: string]: unknown;
  content: Array<{ type: 'text'; text: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: true;
}

/** The MCP result of a tool call. */
export function mcpAnswer<N extends ToolName>(result: ToolCallResult<N>): McpToolAnswer {
  if (!result.ok) return { content: [{ type: 'text', text: JSON.stringify(result.error) }], isError: true };
  const output = result.output as Record<string, unknown>;
  return { content: [{ type: 'text', text: JSON.stringify(output) }], structuredContent: output };
}
