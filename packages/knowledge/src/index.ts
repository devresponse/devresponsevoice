// @devresponse/voice-knowledge (W1-KNOW; design 7.6, 7.7, 10.3, 10.4): facts and knowledge. The
// integrator wires `createKnowledgeService` as the `knowledge` domain service (contracts ToolServices);
// README.md shows the wiring.

export * from './facts.ts';
export * from './hours.ts';
export { createKnowledgePurge, PgKnowledgePurge } from './purge.ts';
export * from './service.ts';
export type { KnowledgeDatabase, KnowledgeTables } from './tables.ts';
