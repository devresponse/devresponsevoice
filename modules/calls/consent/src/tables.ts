// The tables this package uses, from the generated types of db/migrations: the consent records are
// core's (`core.consents`, 20261229000100_core_baseline.sql), the do-not-call list and the National
// DNCL scrubs the calls module's (`calls.do_not_call`, `calls.dncl_scrubs`,
// 20261229000200_calls_baseline.sql).
//
// A record's or entry's source is stored as `source_module` and `source_id` (db/README.md, "Rules");
// the contracts' `ConsentSource` (`{ kind, ref }`) maps onto it with `sourceColumns` and `sourceOf`.

import type { ConsentSource } from '@devresponse/voice-contracts';
import type { CallsDnclScrubsTable, CallsDoNotCallTable, CoreConsentsTable } from '@devresponse/voice-db';

export type ConsentsTable = CoreConsentsTable;
export type DoNotCallTable = CallsDoNotCallTable;
export type DnclScrubsTable = CallsDnclScrubsTable;

/**
 * Where each kind of source is kept: a call is the calls module's call, a message the sms module's
 * message; a reference from the organization's own systems (`api`) or from an import keeps its kind as
 * the source_module, since no module holds it.
 */
export const SOURCE_MODULES = {
  call: 'calls',
  message: 'sms',
  api: 'api',
  import: 'import',
} as const satisfies Record<ConsentSource['kind'], string>;

const KIND_OF_MODULE = new Map<string, ConsentSource['kind']>(
  Object.entries(SOURCE_MODULES).map(([kind, module]) => [module, kind as ConsentSource['kind']]),
);

/** The columns that keep a source. */
export function sourceColumns(source: ConsentSource): { source_module: string; source_id: string } {
  return { source_module: SOURCE_MODULES[source.kind], source_id: source.ref };
}

/**
 * The source as the contracts read it. A module this package doesn't write (another module appending
 * to core.consents) reads as `import`: a record that came from outside the ConsentService.
 */
export function sourceOf(row: { source_module: string; source_id: string }): ConsentSource {
  return { kind: KIND_OF_MODULE.get(row.source_module) ?? 'import', ref: row.source_id };
}
