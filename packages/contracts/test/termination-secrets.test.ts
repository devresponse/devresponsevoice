// FakeTerminationSecrets against terminationSecretsContract (7.3; Q244), then its own test controls.

import { describe, expect, it } from '@devresponse/voice-testing';
import { FakeTerminationSecrets } from '../src/fakes/termination-secrets.ts';
import { terminationSecretsContract } from '../src/suites/termination-secrets.ts';

/** A clock a test moves by hand. */
class ManualClock {
  #ms = Date.parse('2026-12-09T09:00:00Z');
  readonly now = (): Date => new Date(this.#ms);

  advance(ms: number): void {
    this.#ms += ms;
  }
}

terminationSecretsContract('FakeTerminationSecrets', {
  create: () => {
    const clock = new ManualClock();
    return { subject: new FakeTerminationSecrets({ now: clock.now }), driver: { advance: (ms) => clock.advance(ms) } };
  },
});

describe('FakeTerminationSecrets', () => {
  it('fails the next issue when told, and stores nothing', async () => {
    const secrets = new FakeTerminationSecrets();
    secrets.failNextIssue();
    let failed = false;
    try {
      await secrets.issue('trunk_1');
    } catch {
      failed = true;
    }
    expect(failed).toBe(true);
    expect((await secrets.issue('trunk_1')).version).toBe(1);
    expect(secrets.issueCount).toBe(2);
  });

  it('gives every issue a different password', async () => {
    const secrets = new FakeTerminationSecrets();
    const seen = new Set<string>();
    for (let index = 0; index < 50; index += 1) {
      const issued = await secrets.issue(`trunk_${index % 5}`);
      seen.add(issued.password.reveal());
      await secrets.activate(issued.trunkId, issued.version);
    }
    expect(seen.size).toBe(50);
  });
});
