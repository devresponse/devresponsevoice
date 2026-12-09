// W2-CONS's routes (design 10.4 "Consents" and "Do-not-call"), each implemented with the catalog's own
// route object, so its schema and scope stay as declared (packages/api-kit README, "Implementing a
// route"). The scope check already enforces what staff acting for an organization may do from the
// path (contracts Q242): add a do-not-call entry, never record consent or remove an entry. These
// handlers don't check it again.

import {
  createRouter,
  decodeCursor,
  domain,
  encodeCursor,
  outbound,
  type Services,
  services,
} from '@devresponse/voice-api-kit';
import {
  type ContactId,
  type ContactRecord,
  DomainError,
  type E164,
  type OrgTransaction,
} from '@devresponse/voice-contracts';
import { withOrg } from '@devresponse/voice-db';
import { type ConsentPosition, consentJson, doNotCallJson, listConsents } from './api.ts';
import { PostgresConsentService } from './service.ts';

export const routes = createRouter();

/**
 * The consent service as the server wired it. Removing an entry needs this package's own service
 * (its keys), so a stand-in that isn't one is the server's bug: a logged 500.
 */
function consentService(s: Services): PostgresConsentService {
  const service = domain(s, 'consent');
  if (!(service instanceof PostgresConsentService)) {
    throw new Error('domains.consent is not wired with createConsentService (packages/outbound/consent README)');
  }
  return service;
}

/** The organization's contact, or a 404 (10.4 "Errors"). */
async function requireContact(s: Services, tx: OrgTransaction, id: ContactId): Promise<ContactRecord> {
  const contact = await domain(s, 'contacts').get(tx, id);
  if (contact === null) throw new DomainError('not_found', 'No contact with that ID in this organization.');
  return contact;
}

function positionOf(cursor: string): ConsentPosition {
  const position = decodeCursor(cursor);
  if (
    typeof position.at !== 'string' ||
    Number.isNaN(Date.parse(position.at)) ||
    typeof position.seq !== 'string' ||
    !/^[0-9]{1,19}$/.test(position.seq)
  ) {
    throw new DomainError('invalid_input', 'The cursor is not one this list wrote.');
  }
  return { at: new Date(position.at), seq: position.seq };
}

routes.openapi(outbound.listContactConsents, async (c) => {
  const { id } = c.req.valid('param');
  const query = c.req.valid('query');
  const after = query.cursor === undefined ? undefined : positionOf(query.cursor);
  const s = services(c);
  const page = await withOrg(s.db, c.get('orgId'), async (tx) => {
    const contact = await requireContact(s, tx, id as ContactId);
    return listConsents(tx, {
      phone: contact.phone,
      limit: query.limit,
      ...(after === undefined ? {} : { after }),
    });
  });
  return c.json(
    {
      items: page.items.map((record) => consentJson(record, id)),
      next_cursor: page.next === null ? null : encodeCursor({ at: page.next.at.toISOString(), seq: page.next.seq }),
    },
    200,
  );
});

routes.openapi(outbound.createConsent, async (c) => {
  const body = c.req.valid('json');
  const s = services(c);
  const record = await withOrg(s.db, c.get('orgId'), async (tx) => {
    const contact = await requireContact(s, tx, body.contact_id as ContactId);
    return domain(s, 'consent').record(tx, {
      phone: contact.phone,
      channel: body.channel,
      purpose: body.purpose,
      status: body.status,
      source: { kind: 'api', ref: body.source_ref },
      wording: body.wording,
      inWriting: body.in_writing ?? false,
      ...(body.at === undefined ? {} : { at: new Date(body.at) }),
    });
  });
  return c.json(consentJson(record, body.contact_id), 201);
});

routes.openapi(outbound.getDoNotCall, async (c) => {
  const { phone } = c.req.valid('query');
  const s = services(c);
  const entry = await withOrg(s.db, c.get('orgId'), (tx) => domain(s, 'consent').doNotCall(tx, phone as E164));
  return c.json({ listed: entry !== null, entry: entry === null ? null : doNotCallJson(entry) }, 200);
});

routes.openapi(outbound.addDoNotCall, async (c) => {
  const { phone } = c.req.valid('json');
  const s = services(c);
  const caller = c.get('caller');
  const entry = await withOrg(s.db, c.get('orgId'), (tx) =>
    domain(s, 'consent').addDoNotCall(tx, { phone: phone as E164, source: { kind: 'api', ref: caller.userId } }),
  );
  return c.json(doNotCallJson(entry), 201);
});

routes.openapi(outbound.removeDoNotCall, async (c) => {
  const { phone } = c.req.valid('query');
  const s = services(c);
  const consent = consentService(s);
  await withOrg(s.db, c.get('orgId'), (tx) => consent.removeDoNotCall(tx, phone as E164));
  return c.body(null, 204);
});
