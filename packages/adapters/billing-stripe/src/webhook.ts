// Stripe's webhooks: the signature (docs, "Verify webhook signatures manually"), and which record each
// event is about. The header is `t=<seconds>,v1=<mac>[,v1=<mac>…]`, the mac the hex HMAC-SHA256 of
// `<t>.` and the raw body with the endpoint's secret; while a secret is being replaced, Stripe signs with
// both. An event carries the object as it was, which nothing here reads: `BillingProvider.read` asks for
// it as it is now.

import { createHmac, timingSafeEqual } from 'node:crypto';
import {
  INBOUND_WEBHOOKS,
  type ProviderMessage,
  type ProviderRecordKind,
  type Secret,
} from '@devresponse/voice-contracts';
import { z } from 'zod';

export const SIGNATURE_HEADER = 'stripe-signature';

/** The events the endpoint in Stripe sends us (runbook.md), and the kind of record each is about. */
export const EVENTS: Readonly<Record<string, ProviderRecordKind>> = {
  'checkout.session.completed': 'checkout',
  'checkout.session.async_payment_succeeded': 'checkout',
  'checkout.session.async_payment_failed': 'checkout',
  'checkout.session.expired': 'checkout',
  'invoice.created': 'charge',
  'invoice.paid': 'charge',
  'invoice.payment_failed': 'charge',
  'invoice.payment_action_required': 'charge',
  'invoice.voided': 'charge',
  'invoice.marked_uncollectible': 'charge',
  'customer.subscription.updated': 'subscription',
  'customer.subscription.deleted': 'subscription',
  'refund.created': 'refund',
  'refund.updated': 'refund',
  'refund.failed': 'refund',
  'charge.dispute.created': 'dispute',
  'charge.dispute.updated': 'dispute',
  'charge.dispute.closed': 'dispute',
};

const EventSchema = z.object({
  id: z.string().min(1),
  type: z.string().min(1),
  created: z.number().int(),
  data: z.object({ object: z.object({ id: z.string().min(1).optional() }) }),
});

export async function readWebhook(request: Request, secret: Secret | undefined, now: Date): Promise<ProviderMessage[]> {
  const key = secret?.reveal() ?? '';
  if (key === '') throw new Error('STRIPE_WEBHOOK_SECRET is not set');
  const body = Buffer.from(await request.arrayBuffer());
  const parts = (request.headers.get(SIGNATURE_HEADER) ?? '').split(',').map((part) => part.trim().split('='));
  const signedAt = parts.find(([name]) => name === 't')?.[1] ?? '';
  const macs = parts.flatMap(([name, value]) => (name === 'v1' && /^[0-9a-f]{64}$/.test(value ?? '') ? [value] : []));
  if (!/^\d{1,12}$/.test(signedAt) || macs.length === 0) throw new Error('the webhook has no signature');
  const wanted = createHmac('sha256', key).update(`${signedAt}.`).update(body).digest();
  if (!macs.some((mac) => timingSafeEqual(Buffer.from(mac as string, 'hex'), wanted))) {
    throw new Error("the webhook's signature doesn't match");
  }
  if (Math.abs(now.getTime() - Number(signedAt) * 1_000) > INBOUND_WEBHOOKS.REPLAY_WINDOW_MS) {
    throw new Error('the webhook was signed too long ago');
  }
  const event = EventSchema.parse(JSON.parse(body.toString('utf8')));
  const kind = Object.hasOwn(EVENTS, event.type) ? EVENTS[event.type] : undefined;
  const id = event.data.object.id;
  if (kind === undefined || id === undefined) return [];
  return [{ id: event.id, type: event.type, occurredAt: new Date(event.created * 1_000), about: { kind, id } }];
}
