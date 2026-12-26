// Serving MCP over Streamable HTTP, for the call tools (/mcp, 10.3) and the connectors (10.11): a new
// server and transport for each request. Nothing is kept between requests: no session IDs, no stream
// held open, so any edge copy answers any request. Each gets:
// - a 2025-era request (an `initialize`, or a request without the 2026-07-28 envelope): a new
//   low-level Server on a new stateless WebStandardStreamableHTTPServerTransport that answers JSON,
//   never an event stream;
// - a 2026-07-28 request: the SDK's per-request handler (`createMcpHandler`), with a new Server from
//   the same factory, answering JSON.

import {
  createMcpHandler,
  isLegacyRequest,
  type Server,
  WebStandardStreamableHTTPServerTransport,
} from '@modelcontextprotocol/server';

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
