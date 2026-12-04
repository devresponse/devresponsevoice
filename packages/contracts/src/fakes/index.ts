// In-memory fakes of every contract interface: the test doubles (AGENTS.md rule 3). Deterministic,
// with no network and no timers of their own, and a clock that stands still unless a test gives one
// (README "Fakes"). Vendor fakes are provisional until phase 0 (20.1 row 1).

export * from './events.ts';
export * from './org-transaction.ts';
