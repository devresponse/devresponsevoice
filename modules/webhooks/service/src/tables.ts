// The webhooks module's row types, from the generated types of db/migrations
// (20261229001000_webhooks_baseline.sql).

import type { WebhooksDeliveriesTable, WebhooksEndpointsTable, WebhooksEventsTable } from '@devresponse/voice-db';

export type WebhookEndpointsTable = WebhooksEndpointsTable;
export type WebhookDeliveriesTable = WebhooksDeliveriesTable;
export type WebhookEventsTable = WebhooksEventsTable;

export type DeliveryStatus = 'pending' | 'delivered' | 'failed' | 'abandoned';
