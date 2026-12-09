// The server's own jobs (AGENTS.md rule 4), found like every package's. Job data carries IDs only.
// - `server.platform_trunk`: every minute, and once more just after a voice.inbound switch commits
//   (`platformTrunkSwitchEffect`, wired in compose.ts): the operator's trunk at each carrier, made or
//   pointed at the engines in the binding's order (platform-trunk.ts; QUESTIONS.md Q12). It does
//   nothing where `VOICE_PLATFORM_TRUNK_NAME` is unset.

import { jobServices } from '@devresponse/voice-api-kit';
import { BINDING_LOOKUP } from '@devresponse/voice-contracts';
import type { SwitchMade } from '@devresponse/voice-failover';
import { defineJob, type JobSender } from '@devresponse/voice-jobs';
import { z } from 'zod';
import { keepPlatformTrunks, platformTrunkName } from './platform-trunk.ts';

export const platformTrunkJob = defineJob({
  name: 'server.platform_trunk',
  data: z.strictObject({}),
  // One pass at a time, so two never make the same trunk at once, and at most one waiting, so passes
  // don't pile up while a carrier is slow to answer.
  policy: 'stately',
  retry: { limit: 0 },
  timeoutSeconds: 120,
  schedules: [{ cron: '* * * * *', tz: 'UTC', data: {} }],
  async run(job) {
    const name = platformTrunkName();
    if (name === undefined) return;
    await keepPlatformTrunks(jobServices(job), name);
  },
});

/**
 * How long after a voice.inbound switch its pass starts: by then the runner's adapter lookup has read
 * the new binding (BINDING_LOOKUP.CACHE_TTL_MS), so the pass sees the order switched to. A pass that
 * started sooner could read the old order, find the trunk as it was, and change nothing.
 */
export const PLATFORM_TRUNK_AFTER_SWITCH_MS = 2 * BINDING_LOOKUP.CACHE_TTL_MS;

/**
 * The `voice.inbound` entry of W1-FAIL's `SwitchEffects` (7.3: inbound failover "reorders the trunk's
 * origination"): queues a pass of `server.platform_trunk` for just after the switch. If a pass already
 * waits to start, the policy turns this one away, and the minute's next pass finds the new order.
 */
export function platformTrunkSwitchEffect(send: JobSender): (made: SwitchMade) => Promise<void> {
  return async (made) => {
    await send(platformTrunkJob, {}, { startAfter: new Date(made.at.getTime() + PLATFORM_TRUNK_AFTER_SWITCH_MS) });
  };
}

export const jobs = [platformTrunkJob];
