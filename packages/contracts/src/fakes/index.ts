// In-memory fakes of every contract interface: the test doubles (AGENTS.md rule 3). Deterministic,
// with no network and no timers of their own, and a clock that stands still unless a test gives one
// (README "Fakes"). Vendor fakes are provisional until phase 0 (20.1 row 1).

export * from './adapter-lookup.ts';
export * from './billing-provider.ts';
export * from './blob-store.ts';
export * from './carrier.ts';
export * from './credentials.ts';
export * from './document-extractor.ts';
export * from './embedder.ts';
export * from './events.ts';
export * from './greeting-converter.ts';
export * from './key-wrapper.ts';
export * from './mailer.ts';
export * from './org-transaction.ts';
export * from './outbound-route.ts';
export * from './search-index.ts';
export * from './text-model.ts';
export * from './voice-engine.ts';
