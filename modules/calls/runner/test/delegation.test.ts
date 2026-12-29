// Client delegation runs only tools the call was offered (QUESTIONS.md Q14): the tool routes refuse a
// tool that isn't in the call's token, so a delegated answer never asks for one.

import { domain } from '@devresponse/voice-api-kit';
import type { CallContext, ToolDispatcher } from '@devresponse/voice-contracts';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { describe, expect, it } from '@devresponse/voice-testing';
import { answerQuestion, delegationTools, NO_ANSWER } from '../src/delegation.ts';
import { harness } from './harness.ts';
import { CALLER } from './helpers.ts';

const database = useTestDatabase();

const ctx: CallContext = {
  orgId: 'org_run_del',
  agentId: 'agt_org_run_del',
  callId: 'call_run_del',
  direction: 'inbound',
  taskId: null,
  phone: CALLER,
  keypad: true,
} as CallContext;

function withDispatcher() {
  const h = harness(database);
  const asked: string[] = [];
  const dispatcher = {
    call: async (_ctx: CallContext, tool: string) => {
      asked.push(tool);
      return { ok: true, output: { open: true } };
    },
  } as unknown as ToolDispatcher;
  h.services.domains = { ...h.services.domains, toolDispatcher: dispatcher };
  return { h, asked };
}

describe('client delegation tools', () => {
  it('offers inbound only what an inbound call may use, without the call-control tools', () => {
    const tools = delegationTools('inbound');
    expect(tools).toContain('getOrgHours');
    expect(tools).toContain('changeAppointment');
    expect(tools).not.toContain('transferCall');
    expect(tools).not.toContain('endCall');
    expect(tools).not.toContain('setTaskOutcome');
  });

  it('leaves out on an outbound call the tools that depend on its task', () => {
    const tools = delegationTools('outbound');
    expect(tools).toContain('getOrgHours');
    expect(tools).not.toContain('findOpenings');
    expect(tools).not.toContain('transferCall');
  });

  it('runs an offered tool, and answers NO_ANSWER without running one the call was not offered', async () => {
    const { h, asked } = withDispatcher();
    expect(domain(h.services, 'toolDispatcher')).toBeDefined();
    h.model.reply(JSON.stringify({ tool: 'getOrgHours', input: {} }), JSON.stringify({ answer: 'We are open.' }));
    expect(await answerQuestion(h.services, ctx, [], 'Are you open?')).toBe('We are open.');
    expect(asked).toEqual(['getOrgHours']);
    expect(h.model.requests.at(0)?.system).not.toContain('endCall');

    h.model.reply(JSON.stringify({ tool: 'endCall', input: {} }));
    expect(await answerQuestion(h.services, ctx, [], 'Can you hang up?')).toBe(NO_ANSWER);
    expect(asked).toEqual(['getOrgHours']);
  });
});
