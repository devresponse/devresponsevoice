// Authorize.net's webhooks: the signature, and which record each message is about. The header is
// `sha512=<hex>`, the HMAC-SHA512 of the raw body with the account's Signature Key, used as the text it
// is. No time is signed, so an old message can't be told from a new one: that changes nothing, because a
// message only says what to look at, and `BillingProvider.read` asks for it as it is now.

import { createHmac, timingSafeEqual } from 'node:crypto';
import type { ProviderMessage, ProviderRef, Secret } from '@devresponse/voice-contracts';
import { z } from 'zod';
import { instant } from './objects.ts';
import { voidId } from './references.ts';

export const SIGNATURE_HEADER = 'x-anet-signature';

const charge = (id: string): ProviderRef => ({ kind: 'charge', id });

/** The messages the endpoint at Authorize.net sends us (runbook.md), and what each is about. */
export const EVENTS: Readonly<Record<string, (id: string) => ProviderRef>> = {
  'net.authorize.payment.authcapture.created': charge,
  'net.authorize.payment.capture.created': charge,
  'net.authorize.payment.priorAuthCapture.created': charge,
  'net.authorize.payment.fraud.held': charge,
  'net.authorize.payment.fraud.approved': charge,
  'net.authorize.payment.fraud.declined': charge,
  'net.authorize.payment.refund.created': (id) => ({ kind: 'refund', id }),
  // A payment taken back before it settled keeps its ID: the money that goes back has none of its own.
  'net.authorize.payment.void.created': (id) => ({ kind: 'refund', id: voidId(id) }),
};

const MessageSchema = z.object({
  notificationId: z.string().min(1),
  eventType: z.string().min(1),
  eventDate: z.string().min(1),
  payload: z.object({ id: z.coerce.string().min(1).optional() }),
});

export async function readWebhook(request: Request, secret: Secret | undefined): Promise<ProviderMessage[]> {
  const key = secret?.reveal() ?? '';
  if (key === '') throw new Error('AUTHORIZENET_SIGNATURE_KEY is not set');
  const body = Buffer.from(await request.arrayBuffer());
  const mac = /^sha512=([0-9a-f]{128})$/i.exec((request.headers.get(SIGNATURE_HEADER) ?? '').trim())?.[1];
  if (mac === undefined) throw new Error('the webhook has no signature');
  if (!timingSafeEqual(Buffer.from(mac, 'hex'), createHmac('sha512', key).update(body).digest())) {
    throw new Error("the webhook's signature doesn't match");
  }
  const message = MessageSchema.parse(JSON.parse(body.toString('utf8')));
  const { id } = message.payload;
  const about = Object.hasOwn(EVENTS, message.eventType) ? EVENTS[message.eventType] : undefined;
  if (about === undefined || id === undefined) return [];
  return [
    {
      id: message.notificationId,
      type: message.eventType,
      occurredAt: instant(message.eventDate),
      about: about(id),
    },
  ];
}
