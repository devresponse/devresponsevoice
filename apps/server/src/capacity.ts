// The capacity check before an automatic switch (design 7.3; W1-FAIL's `headroomCapacityCheck`):
// new work moves to the fallback only if the calls at once fit within its known limit with 20%
// headroom. The limits are 13.2's, by adapter ID, for the voice engines only: the other dependencies
// (email, LLM jobs, embeddings, search, storage, document extraction, the carrier's calls a second)
// have no limit of calls at once that matters, so their fallbacks always fit (QUESTIONS.md Q8).

import type { Dependency } from '@devresponse/voice-contracts';
import { inModule } from '@devresponse/voice-db';
import { type CapacityCheck, headroomCapacityCheck } from '@devresponse/voice-failover';

/**
 * Calls at once per account, by voice engine (13.2). GPT-Live's tier is the operator's, which the
 * service doesn't know, so it counts the lowest, 50; Ultravox on Pro has no cap; ElevenLabs below
 * Enterprise takes 4 to 40, so 4 (QUESTIONS.md Q8).
 */
export const ENGINE_CALL_LIMITS: Readonly<Record<string, number | null>> = {
  'gpt-live': 50,
  ultravox: null,
  elevenlabs: 4,
};

const DIRECTION_OF: Partial<Record<Dependency, 'inbound' | 'outbound'>> = {
  'voice.inbound': 'inbound',
  'voice.outbound': 'outbound',
};

/**
 * 13.2's limit for a voice engine adapter; null for any other dependency. An engine this table
 * doesn't name counts as 0, so the automatic switch never moves calls to it until its limit is
 * written here.
 */
export function engineCallLimit(dependency: Dependency, adapter: string): number | null {
  if (DIRECTION_OF[dependency] === undefined) return null;
  return adapter in ENGINE_CALL_LIMITS ? (ENGINE_CALL_LIMITS[adapter] ?? null) : 0;
}

/** The server's capacity check: the calls of that direction not ended yet, on every account. */
export function callCapacity(): CapacityCheck {
  return headroomCapacityCheck({
    async callsAtOnce(dependency, tx) {
      const direction = DIRECTION_OF[dependency];
      if (direction === undefined) return 0;
      const row = await inModule(tx, 'calls', (trx) =>
        trx
          .selectFrom('calls.calls')
          .select((eb) => eb.fn.countAll<string>().as('calls'))
          .where('direction', '=', direction)
          .where('ended_at', 'is', null)
          .executeTakeFirst(),
      );
      return Number(row?.calls ?? 0);
    },
    limitOf: engineCallLimit,
  });
}
