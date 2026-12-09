// @devresponse/voice-credentials (W1-CRED, design 7.5, 12): organization credentials and
// `credentialFor`. apps/server builds `OrgCredentials` with a key wrapper (the AWS KMS adapter, or the
// local wrapper outside production), the operator's defaults, W1-FAIL's breakers and the adapter
// lookup, calls `configureCredentials`, and starts `listenForChanges`. README.md shows the wiring.

export * from './alerts.ts';
export * from './changes.ts';
export * from './codec.ts';
export * from './defaults.ts';
export { type CredentialsEnvValues, env as credentialsEnv } from './env.ts';
export * from './envelope.ts';
export { queueOwnerNoticeWith } from './jobs.ts';
export * from './local-wrapper.ts';
export * from './service.ts';
export type { CredentialsTable, CredentialTables } from './tables.ts';
export * from './validation.ts';
export * from './wiring.ts';
