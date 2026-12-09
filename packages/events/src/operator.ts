// The operator's own webhook endpoints (design 10.5: `vendor.*` and `job.dead` go to the operator;
// contracts Q31: "which W1-EVT registers as it chooses"). No route reaches them (10.4 has none): they
// are rows with a null org_id, written only here, as the platform, by whoever holds the deployment
// (QUESTIONS.md Q5). Row-level security keeps them out of every organization's reach.

import type { KeyWrapper } from '@devresponse/voice-contracts';
import { type VoiceDatabase, withPlatform } from '@devresponse/voice-db';
import type { Kysely } from 'kysely';
import type { HostLookup } from './url-guard.ts';
import { createWebhookService, type EndpointInput, type WebhookJson } from './webhooks.ts';

export interface OperatorWebhookOptions {
  db: Kysely<VoiceDatabase>;
  keyWrapper: KeyWrapper;
  lookup?: HostLookup;
}

function service(options: OperatorWebhookOptions) {
  return createWebhookService({
    keyWrapper: options.keyWrapper,
    ...(options.lookup === undefined ? {} : { lookup: options.lookup }),
  });
}

/** Adds an operator endpoint. The secret is returned once; give it to the receiving system. */
export function addOperatorWebhook(
  options: OperatorWebhookOptions,
  input: EndpointInput,
): Promise<{ endpoint: WebhookJson; secret: string }> {
  return withPlatform(options.db, (tx) => service(options).create(tx, input));
}

/** The operator's endpoints, oldest first. */
export async function listOperatorWebhooks(options: OperatorWebhookOptions): Promise<WebhookJson[]> {
  const out: WebhookJson[] = [];
  let cursor: { id: string } | undefined;
  for (;;) {
    const page = await withPlatform(options.db, (tx) => service(options).list(tx, { cursor, limit: 200 }));
    out.push(...page.items);
    if (page.next === null) return out;
    cursor = page.next;
  }
}

export function updateOperatorWebhook(
  options: OperatorWebhookOptions,
  id: string,
  changes: Partial<EndpointInput>,
): Promise<WebhookJson> {
  return withPlatform(options.db, (tx) => service(options).update(tx, id, changes));
}

export function removeOperatorWebhook(options: OperatorWebhookOptions, id: string): Promise<void> {
  return withPlatform(options.db, (tx) => service(options).remove(tx, id));
}
