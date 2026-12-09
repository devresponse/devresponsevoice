// @devresponse/voice-outbound-consent (W2-CONS; design 8, 10.3, 10.4, 11.3, L-1, L-2, L-6): consent
// records, the do-not-call list and the National DNCL scrubs. apps/server wires
// `createConsentService` as `consent` (AGENTS.md "Services"); README.md shows the wiring.

export * from './deps.ts';
export * from './factories.ts';
export * from './keys.ts';
export * from './service.ts';
export type * from './tables.ts';
