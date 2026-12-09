// The knowledge package's part of the organization purge (7.7 steps 1 and the index rebuild), as the
// integrator described the coming contract `KnowledgePurge` (`domain(services, 'knowledgePurge')`).
// TODO(#79): replace with the contracts interface and `domain(s, 'knowledgePurge')` once it is on main.

import type { Services } from '@devresponse/voice-api-kit';

export interface KnowledgePurge {
  /** Drops the organization's spaces in every external search index and checks they count 0; throws while one fails. */
  dropSpaces(orgId: string): Promise<void>;
  /** After the organization's rows are gone: rebuilds the vector indexes when worth it. */
  afterPurge(): Promise<void>;
}

export function knowledgePurgeOf(s: Services): KnowledgePurge {
  const found = (s.domains as Record<string, unknown>).knowledgePurge as KnowledgePurge | undefined;
  if (found === undefined) throw new Error('the "knowledgePurge" service is not wired on this server yet');
  return found;
}
