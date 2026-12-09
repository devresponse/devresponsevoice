// FakeCallHandoff against callHandoffContract (9.1 step 5; QUESTIONS.md Q258), then the controls call
// setup's and the dialer's tests read.

import { describe, expect, it } from '@devresponse/voice-testing';
import { FakeCallHandoff } from '../src/fakes/call-handoff.ts';
import { fakeOrgTransaction } from '../src/fakes/org-transaction.ts';
import { callHandoffContract } from '../src/suites/call-handoff.ts';

callHandoffContract('FakeCallHandoff', {
  create: () => {
    const handoff = new FakeCallHandoff();
    return { subject: handoff, driver: handoff };
  },
});

describe('FakeCallHandoff controls', () => {
  it('hands over a call added with its own ID, and a runner taking it ends its wait', async () => {
    const handoff = new FakeCallHandoff();
    handoff.addCall('org_a', 'call_1');
    await handoff.handOff(fakeOrgTransaction('org_a'), 'call_1');
    expect(handoff.waiting()).toEqual([{ orgId: 'org_a', callId: 'call_1' }]);
    expect(handoff.take('org_a', 'call_1')).toBe(true);
    expect(handoff.take('org_a', 'call_1')).toBe(false);
    expect(handoff.waiting()).toEqual([]);
  });

  it('records every handOff call, the refused ones included', async () => {
    const handoff = new FakeCallHandoff();
    handoff.addCall('org_a', 'call_1');
    await handoff.handOff(fakeOrgTransaction('org_a'), 'call_1');
    await handoff.handOff(fakeOrgTransaction('org_b'), 'call_1').catch(() => undefined);
    expect(handoff.handOffCalls).toEqual([
      { orgId: 'org_a', callId: 'call_1' },
      { orgId: 'org_b', callId: 'call_1' },
    ]);
  });
});
