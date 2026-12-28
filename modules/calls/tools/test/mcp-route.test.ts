// What only POST /mcp does (design 10.3; contracts Q25): the MCP handshake with no session, the
// tools a token names in `tools/list` with their schemas, notifications, a refused tool in a
// `tools/call` or a batch, and the SDK's own client end to end.

import { TOOLS, type ToolDefinition } from '@devresponse/voice-contracts';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { beforeAll, describe, expect, it } from '@devresponse/voice-testing';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { z } from 'zod';
import { postMcp, startToolServer, type ToolServer } from './harness.ts';

const database = useTestDatabase();
let s: ToolServer;

beforeAll(async () => {
  s = await startToolServer(database);
});

const INITIALIZE = {
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'engine', version: '1' } },
} as const;

async function inboundToken(tools?: Parameters<ToolServer['token']>[1]): Promise<string> {
  return s.token(s.ctx(s.a, 'inbound'), tools);
}

describe('POST /mcp', () => {
  it('answers initialize as JSON, offering tools only, with no session ID', async () => {
    const answer = await postMcp(s, await inboundToken(), INITIALIZE);
    expect(answer.status).toBe(200);
    expect(answer.contentType).toContain('application/json');
    expect(answer.body).toMatchObject({
      jsonrpc: '2.0',
      id: 1,
      result: {
        protocolVersion: '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'devresponse-voice-tools' },
      },
    });
    const res = await s.app.request(
      new Request('http://voice.test/mcp', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${await inboundToken()}`,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify(INITIALIZE),
      }),
    );
    expect(res.headers.get('mcp-session-id')).toBeNull();
    await res.text();
  });

  it('accepts a notification with 202 and no body', async () => {
    const answer = await postMcp(s, await inboundToken(), { jsonrpc: '2.0', method: 'notifications/initialized' });
    expect(answer.status).toBe(202);
    expect(answer.body).toBeNull();
  });

  it("lists only the token's tools, in the catalog's order, with the contracts' schemas", async () => {
    const answer = await postMcp(s, await inboundToken(['takeMessage', 'getOrgHours', 'endCall']), {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/list',
    });
    const tools = (answer.body as { result: { tools: Array<Record<string, unknown>> } }).result.tools;
    expect(tools.map((tool) => tool.name)).toEqual(['getOrgHours', 'takeMessage', 'endCall']);
    for (const tool of tools) {
      const definition: ToolDefinition = TOOLS[tool.name as 'getOrgHours'];
      const { $schema: _in, ...input } = z.toJSONSchema(definition.input, { io: 'input' }) as Record<string, unknown>;
      const { $schema: _out, ...output } = z.toJSONSchema(definition.output, { io: 'output' }) as Record<
        string,
        unknown
      >;
      expect(tool.description).toBe(definition.description);
      expect(tool.inputSchema).toEqual(input);
      expect(tool.outputSchema).toEqual(output);
    }
  });

  it("refuses a tools/call for a tool the token doesn't name with a 403 problem, alone or in a batch", async () => {
    const token = await inboundToken(['getOrgHours']);
    const call = (id: number, name: string) => ({
      jsonrpc: '2.0',
      id,
      method: 'tools/call',
      params: { name, arguments: {} },
    });
    const alone = await postMcp(s, token, call(3, 'takeMessage'));
    expect(alone.status).toBe(403);
    expect(alone.contentType).toContain('application/problem+json');
    expect(alone.body).toMatchObject({ code: 'not_allowed' });
    const batch = await postMcp(s, token, [call(4, 'getOrgHours'), call(5, 'takeMessage')]);
    expect(batch.status).toBe(403);
    const noTool = await postMcp(s, token, call(6, 'cancelAllAppointments'));
    expect(noTool.status).toBe(403);
  });

  it('runs a tools/call without arguments as no arguments', async () => {
    const answer = await postMcp(s, await inboundToken(), {
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: { name: 'getOrgHours' },
    });
    expect(answer.status).toBe(200);
    expect(answer.body).toMatchObject({ result: { structuredContent: { today: '2026-01-05' } } });
    expect((answer.body as { result: { isError?: boolean } }).result.isError).toBeUndefined();
  });

  it("answers a body that isn't JSON with the SDK's JSON-RPC parse error, and no tool runs", async () => {
    const answer = await postMcp(s, await inboundToken(), '{"jsonrpc": "2.0", ');
    expect(answer.status).toBe(400);
    expect(answer.body).toMatchObject({ error: { code: -32700 } });
  });

  it('refuses an ended call on every method, the handshake included', async () => {
    const token = await s.token(s.ctx(s.a, 'ended'));
    expect((await postMcp(s, token, INITIALIZE)).status).toBe(401);
    expect((await postMcp(s, token, { jsonrpc: '2.0', id: 8, method: 'tools/list' })).status).toBe(401);
  });

  it('serves only POST: no event stream to open, no session to delete', async () => {
    for (const method of ['GET', 'DELETE']) {
      const res = await s.app.request(
        new Request('http://voice.test/mcp', {
          method,
          headers: { authorization: `Bearer ${await inboundToken()}`, accept: 'text/event-stream' },
        }),
      );
      expect(res.status).not.toBe(200);
      await res.text();
    }
  });
});

describe("the MCP SDK's own client", () => {
  const eras = [
    ['a 2025-era client', 'legacy'],
    ['a 2026-07-28 client', { pin: '2026-07-28' }],
  ] as const;
  for (const [era, mode] of eras) {
    it(`${era} connects, lists the tools and calls one, a new server per request`, async () => {
      const token = await inboundToken(['getOrgHours', 'searchKnowledge']);
      const client = new Client({ name: 'engine', version: '1.0.0' }, { versionNegotiation: { mode } });
      const transport = new StreamableHTTPClientTransport(new URL('http://voice.test/mcp'), {
        fetch: async (url, init) => s.app.request(new Request(url, init)),
        requestInit: { headers: { authorization: `Bearer ${token}` } },
      });
      await client.connect(transport);
      try {
        const listed = await client.listTools();
        expect(listed.tools.map((tool) => tool.name)).toEqual(['getOrgHours', 'searchKnowledge']);
        const found = await client.callTool({ name: 'searchKnowledge', arguments: { query: s.a.question } });
        expect(found.isError).toBeFalsy();
        expect(found.structuredContent).toMatchObject({ passages: [{ text: s.a.answer }] });
        const refused = await client.callTool({ name: 'searchKnowledge', arguments: { query: ' ' } });
        expect(refused.isError).toBe(true);
        expect(refused.structuredContent).toBeUndefined();
        await expect(client.callTool({ name: 'takeMessage', arguments: { body: 'Not allowed.' } })).rejects.toThrow();
        expect(s.fakes.messages.messagesOf(s.a.orgId)).toEqual([]);
      } finally {
        await client.close();
      }
    });
  }
});
