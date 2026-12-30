// The adapters this build codes (design 7.4; packages/jobs `AdapterFactories`), as the adapter lookup
// takes them: for each dependency, a factory per adapter ID. The vendors whose organizations may bring
// their own keys (OpenAI's engine, text model and embedder, and Twilio; 7.5) are given W1-CRED's
// resolver and make an instance per binding. The others hold no organization credential, so one
// instance per process serves every lookup. No adapter needs its settings to be built: a missing
// setting fails the adapter's calls, naming it (each adapter's README).
//
// The binding of each dependency (`ops.vendor_bindings`, seeded by the ops migrations in db/migrations)
// names which of these is live.

import { createAuthorizeNetBilling } from '@devresponse/voice-adapter-billing-authorizenet';
import { createStripeBilling } from '@devresponse/voice-adapter-billing-stripe';
import { twilioCarrierFactory } from '@devresponse/voice-adapter-carrier-twilio';
import { createPostmarkMailer } from '@devresponse/voice-adapter-email-postmark';
import { createResendMailer } from '@devresponse/voice-adapter-email-resend';
import { createSesMailer } from '@devresponse/voice-adapter-email-ses';
import { createCohereEmbedder } from '@devresponse/voice-adapter-embed-cohere';
import { openAiEmbedderFactory } from '@devresponse/voice-adapter-embed-openai';
import { createVoyageEmbedder } from '@devresponse/voice-adapter-embed-voyage';
import { gptLiveFactory } from '@devresponse/voice-adapter-engine-gptlive';
import {
  anthropicSettingsFromEnv,
  createAnthropicChatModel,
  createAnthropicTextModel,
} from '@devresponse/voice-adapter-llm-anthropic';
import { openAiChatModelFactory, openAiTextModelFactory } from '@devresponse/voice-adapter-llm-openai';
import { createPostgresSearchIndex } from '@devresponse/voice-adapter-search-postgres';
import { createR2Store } from '@devresponse/voice-adapter-storage-r2';
import { createS3Store } from '@devresponse/voice-adapter-storage-s3';
import type { CredentialResolver } from '@devresponse/voice-contracts';
import type { Logger } from '@devresponse/voice-core';
import type { VoiceDatabase } from '@devresponse/voice-db';
import type { AdapterFactories } from '@devresponse/voice-jobs';
import { createLocalDocumentExtractor, parserClientSettingsFromEnv } from '@devresponse/voice-parser';
import type { Kysely } from 'kysely';

export interface CodedAdaptersOptions {
  /** W1-CRED's resolver, for the adapters whose vendor holds organization credentials. */
  credentials: Pick<CredentialResolver, 'credentialFor' | 'byId' | 'byRouteToken'>;
  /** The Voice database, which the Postgres search index reads and writes (7.6). */
  db: Kysely<VoiceDatabase>;
  logger: Logger;
  now: () => Date;
}

/** Every coded adapter of this build, by dependency and adapter ID. */
export function codedAdapters(options: CodedAdaptersOptions): AdapterFactories {
  const { credentials, logger, now } = options;
  const engine = gptLiveFactory({ credentials, now });
  const carrier = twilioCarrierFactory({ credentials, now });
  const resend = createResendMailer();
  const ses = createSesMailer();
  const postmark = createPostmarkMailer();
  const anthropic = createAnthropicTextModel({ ...anthropicSettingsFromEnv(), logger });
  const anthropicChat = createAnthropicChatModel();
  const cohere = createCohereEmbedder();
  const voyage = createVoyageEmbedder();
  const postgres = createPostgresSearchIndex({ db: options.db });
  const r2 = createR2Store();
  const s3 = createS3Store();
  const stripe = createStripeBilling();
  const authorizenet = createAuthorizeNetBilling();
  const local = createLocalDocumentExtractor(parserClientSettingsFromEnv());
  return {
    'voice.inbound': { 'gpt-live': engine },
    'voice.outbound': { 'gpt-live': engine },
    carrier: { twilio: carrier },
    'carrier.numbers': { twilio: carrier },
    email: { resend: () => resend, ses: () => ses, postmark: () => postmark },
    'llm.jobs': { openai: openAiTextModelFactory({ credentials, logger }), anthropic: () => anthropic },
    'llm.chat': { openai: openAiChatModelFactory({ credentials }), anthropic: () => anthropicChat },
    embeddings: { openai: openAiEmbedderFactory({ credentials }), cohere: () => cohere, voyage: () => voyage },
    'search.index': { postgres: () => postgres },
    storage: { r2: () => r2, s3: () => s3 },
    'document.extraction': { local: () => local },
    payments: { stripe: () => stripe, authorizenet: () => authorizenet },
  };
}
