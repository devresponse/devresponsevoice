// In-memory fakes of every contract interface: the test doubles (AGENTS.md rule 3). Deterministic,
// with no network and no timers of their own, and a clock that stands still unless a test gives one
// (README "Fakes"). Vendor fakes are provisional until phase 0 (20.1 row 1).

export * from './adapter-lookup.ts';
export * from './appointments.ts';
export * from './billing-catalog.ts';
export * from './billing-limits.ts';
export * from './billing-provider.ts';
export * from './blob-store.ts';
export * from './call-handoff.ts';
export * from './calls.ts';
export * from './carrier.ts';
export * from './chat-channel.ts';
export * from './chat-model.ts';
export * from './consent.ts';
export * from './contacts.ts';
export * from './credentials.ts';
export * from './deletion-log.ts';
export * from './dialer.ts';
export * from './document-extractor.ts';
export * from './email.ts';
export * from './embedder.ts';
export * from './enrolments.ts';
export * from './events.ts';
export * from './greeting-converter.ts';
export * from './key-wrapper.ts';
export * from './knowledge.ts';
export * from './knowledge-purge.ts';
export * from './mailer.ts';
export * from './messages.ts';
export * from './org-transaction.ts';
export * from './outbound-route.ts';
export * from './people.ts';
export * from './plan-roles.ts';
export * from './product-holds.ts';
export * from './rules.ts';
export * from './search-index.ts';
export * from './sms.ts';
export * from './tasks.ts';
export * from './termination-secrets.ts';
export * from './text-model.ts';
export * from './tool-dispatcher.ts';
export * from './uploads.ts';
export * from './voice-engine.ts';
