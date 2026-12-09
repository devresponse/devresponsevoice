// What only POST /tools/{name} does: its body as the tool's input, a name that is no tool, and the
// log lines of a failure answered `unavailable`.

import { TOOL_UNAVAILABLE_MESSAGE } from '@devresponse/voice-contracts';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { beforeAll, describe, expect, it } from '@devresponse/voice-testing';
import { startToolServer, type ToolServer } from './harness.ts';
import { recordingLogger } from './logs.ts';

const database = useTestDatabase();
const recorded = recordingLogger();
let s: ToolServer;

beforeAll(async () => {
  s = await startToolServer(database, { logger: recorded.logger });
});

async function post(name: string, body: string | null, token?: string): Promise<{ status: number; body: unknown }> {
  const res = await s.app.request(
    new Request(`http://voice.test/tools/${name}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token ?? (await s.token(s.ctx(s.a, 'inbound')))}`,
        'content-type': 'application/json',
      },
      ...(body === null ? {} : { body }),
    }),
  );
  const text = await res.text();
  return { status: res.status, body: text === '' ? null : JSON.parse(text) };
}

describe('POST /tools/{name}', () => {
  it('an empty body is no arguments', async () => {
    const answer = await post('getOrgHours', null);
    expect(answer.status).toBe(200);
    expect(answer.body).toMatchObject({ today: '2026-01-05' });
    expect((await post('getServices', '  ')).status).toBe(200);
  });

  it("a body that isn't JSON, or isn't an object, is invalid_input as a tool answer", async () => {
    for (const body of ['{"query": ', '"walk-ins"', '[1, 2]']) {
      const answer = await post('searchKnowledge', body);
      expect(answer.status).toBe(200);
      expect(answer.body).toMatchObject({ error: { code: 'invalid_input' } });
    }
  });

  it('a name that is no tool is a 422 problem, before anything is read', async () => {
    for (const name of ['cancelAllAppointments', 'toString', 'TakeMessage']) {
      const answer = await post(name, '{}');
      expect(answer.status).toBe(422);
    }
  });

  it("a service's failure is answered unavailable, with nothing of its detail, and logged with the call's IDs", async () => {
    const original = s.fakes.knowledge.getServices.bind(s.fakes.knowledge);
    s.fakes.knowledge.getServices = async () => {
      throw new Error('the facts table is locked (detail)');
    };
    try {
      recorded.lines.length = 0;
      const answer = await post('getServices', '{}');
      expect(answer).toEqual({
        status: 200,
        body: { error: { code: 'unavailable', message: TOOL_UNAVAILABLE_MESSAGE } },
      });
      const line = recorded.lines.find((each) => each.level === 'error');
      if (line === undefined) throw new Error('expected an error line');
      expect(line.fields).toMatchObject({ org_id: s.a.orgId, call_id: s.a.inboundCall, tool: 'getServices' });
      expect(String((line.fields.error as Error).message)).toContain('detail');
    } finally {
      s.fakes.knowledge.getServices = original;
    }
  });

  it("logs a revoked token's reason with its IDs", async () => {
    recorded.lines.length = 0;
    const answer = await post('getOrgHours', '{}', await s.token(s.ctx(s.a, 'ended')));
    expect(answer.status).toBe(401);
    const line = recorded.lines.find((each) => each.fields.reason !== undefined);
    expect(line?.fields).toMatchObject({ reason: 'call_ended', org_id: s.a.orgId, call_id: s.a.endedCall });
  });
});
