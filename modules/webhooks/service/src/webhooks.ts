// Webhook endpoints and their delivery logs (design 10.4 "Webhooks", 10.5; brief W1-EVT; docs/briefs
// QUESTIONS.md Q6). An organization's endpoints are reached in its own transaction (`withOrg`), so
// row-level security keeps them its own. The operator's endpoints have a null org_id and are written
// only here, through `withPlatform` (QUESTIONS.md Q5): no route reaches them.

import {
  DomainError,
  EVENT_DELIVERY,
  type EventType,
  isEventType,
  type KeyWrapper,
  type OrgTransaction,
} from '@devresponse/voice-contracts';
import { newId } from '@devresponse/voice-core';
import { inModule, type ModuleTransaction, type PlatformTransaction } from '@devresponse/voice-db';
import { sql } from 'kysely';
import { lastFour, newSigningSecret, sealSecret } from './secrets.ts';
import type { WebhookDeliveriesTable, WebhookEndpointsTable } from './tables.ts';
import { checkWebhookUrl, type HostLookup, WebhookUrlError } from './url-guard.ts';

/** An endpoint as `/v1/webhooks` shows it (catalog `WebhookSchema`). */
export interface WebhookJson {
  id: string;
  url: string;
  events: EventType[];
  enabled: boolean;
  secret_last4: string;
  created_at: string;
  updated_at: string;
}

/** A delivery as the log shows it (catalog `WebhookDeliverySchema`). */
export interface WebhookDeliveryJson {
  id: string;
  event_id: string;
  event_type: EventType;
  status: 'pending' | 'delivered' | 'failed';
  attempts: number;
  last_status_code: number | null;
  next_attempt_at: string | null;
  created_at: string;
}

export interface EndpointInput {
  url: string;
  /** Empty or absent: every webhook event of the endpoint's scope. */
  events?: readonly string[];
  enabled?: boolean;
}

/** A page: after the cursor's ID. IDs are ULIDs, so they sort by creation time (core `newId`). */
export interface PageInput {
  cursor?: { id: string } | undefined;
  limit: number;
}

type EndpointRow = Pick<
  WebhookEndpointsTable,
  'id' | 'url' | 'secret_last4' | 'event_types' | 'enabled' | 'created_at' | 'updated_at'
> & { event_types: string[]; enabled: boolean; created_at: Date; updated_at: Date };

const ENDPOINT_COLUMNS = ['id', 'url', 'secret_last4', 'event_types', 'enabled', 'created_at', 'updated_at'] as const;

export function endpointJson(row: EndpointRow): WebhookJson {
  return {
    id: row.id,
    url: row.url,
    events: row.event_types.filter(isEventType),
    enabled: row.enabled,
    secret_last4: row.secret_last4,
    created_at: row.created_at.toISOString(),
    updated_at: row.updated_at.toISOString(),
  };
}

type DeliveryRow = Pick<WebhookDeliveriesTable, 'id' | 'event_id' | 'payload' | 'status' | 'last_status'> & {
  event_id: string;
  payload: Record<string, unknown>;
  status: 'pending' | 'delivered' | 'failed';
  attempts: number;
  last_status: number | null;
  next_attempt_at: Date | null;
  created_at: Date;
};

export function deliveryJson(row: DeliveryRow): WebhookDeliveryJson {
  return {
    id: row.id,
    event_id: String(row.event_id),
    event_type: row.payload.type as EventType,
    status: row.status,
    attempts: row.attempts,
    last_status_code: row.last_status,
    next_attempt_at: row.next_attempt_at?.toISOString() ?? null,
    created_at: row.created_at.toISOString(),
  };
}

/** Checks a URL as a request input: a 422 pointing at `url` when it may not be used. */
async function checkedUrl(url: string, lookup: HostLookup | undefined): Promise<string> {
  try {
    return (await checkWebhookUrl(url, lookup)).toString();
  } catch (error) {
    if (error instanceof WebhookUrlError) throw new DomainError('invalid_input', error.message);
    throw error;
  }
}

/** Runs `work` as the webhooks module, with the transaction's organization (null for the operator's). */
function scoped<T>(
  tx: OrgTransaction | PlatformTransaction,
  work: (trx: ModuleTransaction<'webhooks'>, orgId: string | null) => Promise<T>,
): Promise<T> {
  const orgId = (tx as { orgId?: unknown }).orgId;
  return inModule(tx, 'webhooks', (trx) => work(trx, typeof orgId === 'string' ? orgId : null));
}

/** The rows of a transaction's scope: its organization's, or the operator's (org_id null). */
function inScope(orgId: string | null) {
  return orgId === null ? sql<boolean>`org_id is null` : sql<boolean>`org_id = ${orgId}`;
}

export interface WebhookServiceOptions {
  keyWrapper: KeyWrapper;
  /** Resolves host names for the URL check. Default: the system resolver. */
  lookup?: HostLookup;
}

/** The endpoints and deliveries of one scope: an organization's (`withOrg`) or the operator's (`withPlatform`). */
export function createWebhookService(options: WebhookServiceOptions) {
  const { keyWrapper, lookup } = options;

  /** One endpoint of the scope; `forUpdate` locks it, so an If-Match check holds until the change commits. */
  async function findEndpoint(trx: ModuleTransaction<'webhooks'>, orgId: string | null, id: string, forUpdate = false) {
    let query = trx
      .selectFrom('webhooks.endpoints')
      .select([...ENDPOINT_COLUMNS])
      .where(inScope(orgId))
      .where('id', '=', id);
    if (forUpdate) query = query.forUpdate();
    const row = await query.executeTakeFirst();
    if (row === undefined) throw new DomainError('not_found', 'No webhook endpoint has this ID.');
    return row as EndpointRow;
  }

  return {
    /** Adds an endpoint. Its secret is returned here once and never again (10.4). */
    async create(
      tx: OrgTransaction | PlatformTransaction,
      input: EndpointInput,
    ): Promise<{ endpoint: WebhookJson; secret: string }> {
      return scoped(tx, async (trx, orgId) => {
        const url = await checkedUrl(input.url, lookup);
        const id = newId('webhookEndpoint');
        const secret = newSigningSecret();
        const row = await trx
          .insertInto('webhooks.endpoints')
          .values({
            id,
            org_id: orgId,
            url,
            secret_ciphertext: await sealSecret(keyWrapper, id, secret),
            secret_last4: lastFour(secret),
            event_types: [...new Set(input.events ?? [])],
            enabled: input.enabled ?? true,
          })
          .returning([...ENDPOINT_COLUMNS])
          .executeTakeFirstOrThrow();
        return { endpoint: endpointJson(row as EndpointRow), secret };
      });
    },

    async list(
      tx: OrgTransaction | PlatformTransaction,
      page: PageInput,
    ): Promise<{ items: WebhookJson[]; next: { id: string } | null }> {
      return scoped(tx, async (trx, orgId) => {
        let query = trx
          .selectFrom('webhooks.endpoints')
          .select([...ENDPOINT_COLUMNS])
          .where(inScope(orgId));
        if (page.cursor !== undefined) query = query.where('id', '>', page.cursor.id);
        const rows = (await query
          .orderBy('id')
          .limit(page.limit + 1)
          .execute()) as EndpointRow[];
        const items = rows.slice(0, page.limit);
        const last = items.at(-1);
        const next = rows.length > page.limit && last !== undefined ? { id: last.id } : null;
        return { items: items.map(endpointJson), next };
      });
    },

    async get(tx: OrgTransaction | PlatformTransaction, id: string): Promise<WebhookJson> {
      return scoped(tx, async (trx, orgId) => {
        return endpointJson(await findEndpoint(trx, orgId, id));
      });
    },

    /**
     * Changes an endpoint. `check` runs on the endpoint as it is before the change (an If-Match
     * check); a new URL is checked like a new endpoint's.
     */
    async update(
      tx: OrgTransaction | PlatformTransaction,
      id: string,
      changes: Partial<EndpointInput>,
      check: (current: WebhookJson) => void = () => {},
    ): Promise<WebhookJson> {
      return scoped(tx, async (trx, orgId) => {
        check(endpointJson(await findEndpoint(trx, orgId, id, true)));
        const values: { url?: string; event_types?: string[]; enabled?: boolean } = {};
        if (changes.url !== undefined) values.url = await checkedUrl(changes.url, lookup);
        if (changes.events !== undefined) values.event_types = [...new Set(changes.events)];
        if (changes.enabled !== undefined) values.enabled = changes.enabled;
        if (Object.keys(values).length === 0) return endpointJson(await findEndpoint(trx, orgId, id));
        const row = await trx
          .updateTable('webhooks.endpoints')
          .set(values)
          .where(inScope(orgId))
          .where('id', '=', id)
          .returning([...ENDPOINT_COLUMNS])
          .executeTakeFirstOrThrow();
        return endpointJson(row as EndpointRow);
      });
    },

    /** Removes an endpoint and its delivery log; deliveries still waiting are not sent. */
    async remove(
      tx: OrgTransaction | PlatformTransaction,
      id: string,
      check: (current: WebhookJson) => void = () => {},
    ): Promise<void> {
      return scoped(tx, async (trx, orgId) => {
        check(endpointJson(await findEndpoint(trx, orgId, id, true)));
        await trx.deleteFrom('webhooks.endpoints').where(inScope(orgId)).where('id', '=', id).execute();
      });
    },

    /** An endpoint's delivery log, newest first. */
    async deliveries(
      tx: OrgTransaction | PlatformTransaction,
      endpointId: string,
      page: PageInput,
    ): Promise<{ items: WebhookDeliveryJson[]; next: { id: string } | null }> {
      return scoped(tx, async (trx, orgId) => {
        await findEndpoint(trx, orgId, endpointId);
        let query = trx
          .selectFrom('webhooks.deliveries')
          .select([
            'id',
            sql<string>`event_id::text`.as('event_id'),
            'payload',
            'status',
            'attempts',
            'last_status',
            'next_attempt_at',
            'created_at',
          ])
          .where(inScope(orgId))
          .where('endpoint_id', '=', endpointId);
        if (page.cursor !== undefined) query = query.where('id', '<', page.cursor.id);
        const rows = (await query
          .orderBy('id', 'desc')
          .limit(page.limit + 1)
          .execute()) as DeliveryRow[];
        const items = rows.slice(0, page.limit);
        const last = items.at(-1);
        const next = rows.length > page.limit && last !== undefined ? { id: last.id } : null;
        return { items: items.map(deliveryJson), next };
      });
    },

    /**
     * Sends a delivery again, from its own payload copy: it is pending at once, with a fresh 72-hour
     * retry window and its attempts counted from zero (QUESTIONS.md Q6).
     */
    async replay(
      tx: OrgTransaction | PlatformTransaction,
      endpointId: string,
      deliveryId: string,
    ): Promise<WebhookDeliveryJson> {
      return scoped(tx, async (trx, orgId) => {
        await findEndpoint(trx, orgId, endpointId);
        const row = await trx
          .updateTable('webhooks.deliveries')
          .set({
            status: 'pending',
            attempts: 0,
            next_attempt_at: sql<Date>`now()`,
            retry_until: sql<Date>`now() + make_interval(secs => ${EVENT_DELIVERY.WEBHOOK_RETRY_WINDOW_MS / 1000})`,
            delivered_at: null,
          })
          .where(inScope(orgId))
          .where('id', '=', deliveryId)
          .where('endpoint_id', '=', endpointId)
          .returning([
            'id',
            sql<string>`event_id::text`.as('event_id'),
            'payload',
            'status',
            'attempts',
            'last_status',
            'next_attempt_at',
            'created_at',
          ])
          .executeTakeFirst();
        if (row === undefined) throw new DomainError('not_found', 'This endpoint has no delivery with this ID.');
        return deliveryJson(row as DeliveryRow);
      });
    },
  };
}

export type WebhookService = ReturnType<typeof createWebhookService>;
