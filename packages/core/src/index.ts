// @devresponse/voice-core (F2, design 20.2): config with env schema discovery, problem+json errors,
// prefixed IDs, the logger, OpenTelemetry spans and metrics. Every other Voice package may import it.
// Tests reach the metrics recorder through `@devresponse/voice-core/testing`.

export * from './config.ts';
export { env as coreEnv } from './env.ts';
export * from './errors.ts';
export * from './ids.ts';
export * from './logger.ts';
export * from './metrics.ts';
export * from './telemetry.ts';
export * from './workspace.ts';
