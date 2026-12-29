// The calls module's tables the safety net owns, from the generated types of db/migrations
// (20261229000200_calls_baseline.sql): `calls.safety_net_accounts`, a platform table, and the rows of
// `calls.voicemails` whose source is `safety_net`. Code reaches them inside `inModule(tx, 'calls')`.

import type { CallsSafetyNetAccountsTable, CallsVoicemailsTable } from '@devresponse/voice-db';

export type SafetyNetAccountsTable = CallsSafetyNetAccountsTable;
export type VoicemailsTable = CallsVoicemailsTable;

/** `calls.voicemails.source` of a voicemail the carrier's safety net recorded. */
export const SAFETY_NET_SOURCE = 'safety_net';
