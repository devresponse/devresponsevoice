// Numbers (design 10.4 "Numbers"; 7.5 "Trunks"; briefs QUESTIONS.md Q13). Searching and buying are new
// work on `carrier.numbers`, run through `withFailover('carrier.numbers', …, { orgId })` (10.6), which
// binds the carrier to the organization's credential (its own account, or the operator's) and records
// the outcome toward that account's breaker (7.3); the credential is read again inside the run for the
// texts' route token and the row. An existing number stays with the carrier and the account that hold
// it, so releasing one binds the carrier to the row's own credential.
//
// Buying runs in three steps, so no transaction stays open across a vendor request: checks in one
// organization transaction; the trunk and the purchase at the carrier; then the row, in a second
// transaction that locks the organization and counts again. A number bought that can't be kept (the
// allowance filled meanwhile, the number already recorded, the agent gone) is released at once.
// Until Wave 4's plans, a number is bought only on a managed account and within its allowance
// (briefs: "the limits don't count numbers"; QUESTIONS.md Q19).

import { env as apiKitEnv, domain, type Services } from '@devresponse/voice-api-kit';
import {
  type Carrier,
  type Credential,
  DomainError,
  type E164,
  type OrgId,
  type OrgTransaction,
  OwnCarrierUnavailableError,
  type TrunkRef,
  VendorError,
} from '@devresponse/voice-contracts';
import { errorReason, newId } from '@devresponse/voice-core';
import { type CorePhoneNumbersTable, withOrg, withPlatform } from '@devresponse/voice-db';
import { type Selectable, sql } from 'kysely';
import { core } from './db.ts';
import { isUniqueViolation } from './pg-errors.ts';

export type NumberRow = Selectable<CorePhoneNumbersTable>;

const origins = new WeakMap<Services, string | undefined>();

/**
 * Sets the origin carriers send a number's texts to, for one `Services` (tests, or a server that has
 * read it already). Without it, the API kit's `VOICE_PUBLIC_ORIGIN` is read when a number is bought.
 */
export function usePublicOrigin(services: Services, origin: string | undefined): void {
  origins.set(services, origin);
}

function publicOrigin(services: Services): string | undefined {
  return origins.has(services) ? origins.get(services) : apiKitEnv.read().VOICE_PUBLIC_ORIGIN;
}

/** A number as the API shows it (PhoneNumberSchema). */
export function numberJson(row: NumberRow) {
  return {
    id: row.id,
    phone: row.e164,
    agent_id: row.agent_id,
    verified_caller_id: verifiedCallerId(row),
    releases_at: row.release_at?.toISOString() ?? null,
    created_at: row.created_at.toISOString(),
    updated_at: row.updated_at.toISOString(),
  };
}

/**
 * A number may be shown as the caller ID on outbound calls (QUESTIONS.md Q18): one bought here, on a
 * trunk in the account that holds it, always may; another only where a carrier verified it (11.3).
 */
export function verifiedCallerId(row: Pick<NumberRow, 'trunk_id' | 'carrier' | 'verified_caller_id_on'>): boolean {
  return row.trunk_id !== null || row.verified_caller_id_on.includes(row.carrier);
}

export async function listNumbers(
  tx: OrgTransaction,
  options: { limit: number; after?: string },
): Promise<{ items: NumberRow[]; nextAfter: string | null }> {
  const rows = await core(tx, (db) => {
    let query = db
      .selectFrom('core.phone_numbers')
      .selectAll()
      .orderBy('id')
      .limit(options.limit + 1);
    if (options.after !== undefined) query = query.where('id', '>', options.after);
    return query.execute();
  });
  const items = rows.slice(0, options.limit);
  return { items, nextAfter: rows.length > options.limit ? (items.at(-1)?.id ?? null) : null };
}

/** The countries numbers are sold in (10.4: launch in Canada, then the US). */
const COUNTRIES = ['CA', 'US'] as const;
type Country = (typeof COUNTRIES)[number];

function isCountry(value: string): value is Country {
  return (COUNTRIES as readonly string[]).includes(value);
}

/**
 * Maps a carrier's failure to the API's answer: the request's fault is 409, the carrier's 503. The
 * customer reads only that it didn't work, so the reason goes to the log: a refused key would
 * otherwise look like a carrier that is busy for a minute.
 */
export function carrierProblem(s: Services, orgId: string, error: unknown, what: string): unknown {
  if (error instanceof OwnCarrierUnavailableError) {
    return new DomainError(
      'unavailable',
      `The organization's own carrier account can't be used now (${error.reason}). Fix it under credentials, then try again.`,
      { cause: error },
    );
  }
  if (!(error instanceof VendorError)) return error;
  s.logger.warn(`the carrier couldn't ${what}`, {
    org_id: orgId,
    carrier: error.adapter,
    kind: error.kind,
    status: error.status,
    error_message: errorReason(error),
  });
  if (error.kind === 'invalid_request' || error.kind === 'not_found') {
    return new DomainError('conflict', `The carrier refused to ${what}. Pick another number and try again.`, {
      cause: error,
    });
  }
  return new DomainError('unavailable', `The carrier couldn't ${what} just now. Try again in a minute.`, {
    cause: error,
  });
}

export async function searchAvailable(
  s: Services,
  orgId: string,
  query: { country: string; areaCode?: string | undefined; limit: number },
): Promise<E164[]> {
  if (!isCountry(query.country)) {
    throw new DomainError('invalid_input', `Numbers are sold in ${COUNTRIES.join(' and ')} only.`);
  }
  const country = query.country;
  try {
    const found = await domain(s, 'failover').withFailover(
      'carrier.numbers',
      (carrier) =>
        carrier.searchNumbers({ country, ...(query.areaCode === undefined ? {} : { areaCode: query.areaCode }) }),
      { orgId: orgId as OrgId },
    );
    return found.slice(0, query.limit);
  } catch (error) {
    throw carrierProblem(s, orgId, error, 'list numbers');
  }
}

/** The trunk a new number goes on, as briefs QUESTIONS.md Q13 reads it. */
export interface TrunkChoice {
  ref: TrunkRef;
  /** The `trunks` row's ID. */
  id: string;
}

/** The name of an organization's own trunk at its carrier: unique within the account (contracts Q250). */
export function orgTrunkName(orgId: string): string {
  return `voice-${orgId}`;
}

function trunkRef(row: {
  carrier: string;
  carrier_trunk_id: string;
  termination_uri: string | null;
  credential_id: string;
}): TrunkRef {
  return {
    carrier: row.carrier as TrunkRef['carrier'],
    carrierTrunkId: row.carrier_trunk_id,
    terminationUri: row.termination_uri,
    credentialId: row.credential_id as TrunkRef['credentialId'],
  };
}

/** The operator's trunk at `carrierId`, in its default account (org_id null), or null. */
async function platformTrunk(s: Services, carrierId: string, credentialId: string) {
  return withPlatform(s.db, (tx) =>
    core(tx, (db) =>
      db
        .selectFrom('core.trunks')
        .select(['id', 'carrier', 'carrier_trunk_id', 'termination_uri', 'credential_id', 'disaster_recovery_url'])
        .where('org_id', 'is', null)
        .where('carrier', '=', carrierId)
        .where('credential_id', '=', credentialId)
        .orderBy('id')
        .executeTakeFirst(),
    ),
  );
}

function noPlatformTrunk(s: Services, carrierId: string): DomainError {
  // The runner's job makes it once VOICE_PLATFORM_TRUNK_NAME is set (apps/server QUESTIONS.md Q12).
  s.logger.error('no platform trunk at the carrier: set VOICE_PLATFORM_TRUNK_NAME on the runner', {
    carrier: carrierId,
  });
  return new DomainError(
    'unavailable',
    "Numbers can't be bought yet: the platform's trunk isn't ready. Try again later.",
  );
}

/** One origination address of a trunk, as `TrunkSpec.origination` and `trunks.origination` hold it. */
export interface OriginationAddress {
  uri: string;
  priority: number;
}

/** Where an organization's own trunk sends its calls now (`orgOrigination`). */
export interface OrgOrigination {
  /** Every voice.inbound engine in the binding's order, at the SIP address of its credential. */
  origination: OriginationAddress[];
  /** The engines, by adapter ID, at the organization's own project or account (credential `source` `org`). */
  own: string[];
  /** The other engines, at the operator's. */
  operator: string[];
}

/**
 * Where an organization's own trunk sends its calls now (7.5 "Trunks"; briefs Q13; QUESTIONS.md Q34):
 * every voice.inbound engine in the binding's order, each at the SIP address of the credential that
 * `credentialFor` answers for the organization, which is its own project while its key is `valid` and
 * the breaker on its account is closed, and the operator's otherwise. chooseTrunk makes a trunk with
 * it when a number is bought, and the keeper (org-trunks.ts) points every trunk at it each minute.
 * Neither records an outcome on the key, so they read it with `{ probe: false }`: a half-open breaker
 * counts as open, and its probe place is left to work that reports one, such as a call's summary
 * (contracts Q272).
 */
export async function orgOrigination(s: Services, orgId: string): Promise<OrgOrigination> {
  const credentials = domain(s, 'credentials');
  const engines = s.adapters.adapters('voice.inbound');
  const answers = await Promise.all(
    engines.map(({ adapter }) => credentials.credentialFor(orgId, adapter.vendor, { probe: false })),
  );
  const result: OrgOrigination = { origination: [], own: [], operator: [] };
  for (const [index, { id, adapter }] of engines.entries()) {
    const credential = answers[index] as Credential;
    result.origination.push({ uri: await adapter.sipUri(credential), priority: index });
    (credential.source === 'org' ? result.own : result.operator).push(id);
  }
  return result;
}

/** The organization's own trunk at the carrier, in the account of `credentialId`, or undefined. */
async function ownTrunk(s: Services, orgId: string, carrierId: string, credentialId: string) {
  return withOrg(s.db, orgId, (tx) =>
    core(tx, (db) =>
      db
        .selectFrom('core.trunks')
        .select('id')
        .where('carrier', '=', carrierId)
        .where('credential_id', '=', credentialId)
        .where('name', '=', orgTrunkName(orgId))
        .executeTakeFirst(),
    ),
  );
}

/**
 * Chooses, or makes, the trunk a number bought for `orgId` at `carrier` goes on (briefs Q13): the
 * operator's trunk while the organization uses the operator's carrier account and OpenAI project and
 * has no trunk of its own in that account; otherwise its own trunk in the account that buys the
 * number, made or patched with `ensureTrunk` before its row is written. An organization whose own
 * key is refused keeps buying onto the trunk of its own it already has, which the keeper points back
 * at its project once the key passes (org-trunks.ts; QUESTIONS.md Q34). The trunk's safety net: in
 * the operator's account, the platform trunk's disaster recovery URL; in the organization's own
 * carrier account, none from here, so the safety net's sync points it at that account's own
 * Function, and a patch keeps the URL the sync set (Q34).
 */
export async function chooseTrunk(
  s: Services,
  orgId: string,
  carrier: Carrier,
  carrierCredential: Credential,
): Promise<TrunkChoice> {
  const { origination, own: ownEngines } = await orgOrigination(s, orgId);
  const ownAccount = carrierCredential.source === 'org';
  const existing = await ownTrunk(s, orgId, carrier.id, carrierCredential.id);
  const platform = await platformTrunk(s, carrier.id, `env:${carrier.vendor}`);
  if (!ownAccount && ownEngines.length === 0 && existing === undefined) {
    if (platform === undefined || platform.credential_id !== carrierCredential.id) throw noPlatformTrunk(s, carrier.id);
    return { id: platform.id, ref: trunkRef(platform) };
  }
  if (platform === undefined) throw noPlatformTrunk(s, carrier.id);
  const name = orgTrunkName(orgId);
  const disasterRecoveryUrl = platform.disaster_recovery_url;
  const ref = await carrier.ensureTrunk(
    ownAccount ? { name, origination } : { name, origination, disasterRecoveryUrl },
  );
  const row = await withOrg(s.db, orgId, (tx) =>
    core(tx, async (db) => {
      const values = {
        carrier: ref.carrier,
        carrier_trunk_id: ref.carrierTrunkId,
        origination: JSON.stringify(origination),
        termination_uri: ref.terminationUri,
        ...(ownAccount ? {} : { disaster_recovery_url: disasterRecoveryUrl }),
      };
      const found = await db
        .selectFrom('core.trunks')
        .select('id')
        .where('carrier', '=', ref.carrier)
        .where('credential_id', '=', ref.credentialId)
        .where('name', '=', name)
        .executeTakeFirst();
      if (found !== undefined) {
        await db.updateTable('core.trunks').set(values).where('id', '=', found.id).execute();
        return found;
      }
      return db
        .insertInto('core.trunks')
        .values({
          id: newId('trunk', s.now().getTime()),
          org_id: tx.orgId,
          credential_id: ref.credentialId,
          name,
          ...values,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
    }),
  );
  return { id: row.id, ref };
}

async function countNumbers(tx: OrgTransaction): Promise<number> {
  const row = await core(tx, (db) =>
    db
      .selectFrom('core.phone_numbers')
      .select((eb) => eb.fn.countAll<string>().as('n'))
      .executeTakeFirstOrThrow(),
  );
  return Number(row.n);
}

/** Refuses one number more than the tier allows (`plan_required`). */
async function checkRoom(s: Services, tx: OrgTransaction): Promise<void> {
  await domain(s, 'limits').requireRoom(tx, 'phone_numbers', (await countNumbers(tx)) + 1);
}

/** The agent must be the organization's and live. Locked, so one being deleted now can't be given a number. */
async function checkAgent(tx: OrgTransaction, agentId: string | null | undefined): Promise<void> {
  if (agentId === null || agentId === undefined) return;
  const agent = await core(tx, (db) =>
    db
      .selectFrom('core.agents')
      .select('id')
      .where('id', '=', agentId)
      .where('deleted_at', 'is', null)
      .forKeyShare()
      .executeTakeFirst(),
  );
  if (agent === undefined) throw new DomainError('not_found', 'No agent with that ID in this organization.');
}

/** Buys `phone` for the organization and answers its row (10.4 `POST /v1/numbers`). */
export async function buyNumber(
  s: Services,
  orgId: string,
  input: { phone: string; agentId?: string | undefined },
): Promise<NumberRow> {
  const origin = publicOrigin(s);
  await withOrg(s.db, orgId, async (tx) => {
    await checkRoom(s, tx);
    await checkAgent(tx, input.agentId);
  });
  if (origin === undefined) {
    s.logger.error('VOICE_PUBLIC_ORIGIN is not set, so no number can be bought: carriers need its text URL');
    throw new DomainError(
      'unavailable',
      "Numbers can't be bought yet: the platform's address isn't set. Try again later.",
    );
  }
  let purchase: { carrier: Carrier; credential: Credential; trunk: TrunkChoice; numberId: string };
  try {
    purchase = await domain(s, 'failover').withFailover(
      'carrier.numbers',
      async (carrier) => {
        // The account withFailover bound the carrier to: the same answer, for the route token and the row.
        const credential = await domain(s, 'credentials').credentialFor(orgId, carrier.vendor);
        const trunk = await chooseTrunk(s, orgId, carrier, credential);
        const smsUrl = `${origin}/hooks/${carrier.id}/${encodeURIComponent(credential.routeToken)}/sms`;
        const bought = await carrier.buyNumber(input.phone as E164, trunk.ref, smsUrl);
        return { carrier, credential, trunk, numberId: bought.numberId };
      },
      { orgId: orgId as OrgId },
    );
  } catch (error) {
    throw carrierProblem(s, orgId, error, 'sell that number');
  }
  const { carrier, credential, trunk } = purchase;
  const bought = { numberId: purchase.numberId };
  try {
    return await withOrg(s.db, orgId, async (tx) => {
      // Locks the organization, so two purchases at once count one after the other. The organization's
      // own role may update core.orgs (its time zone), so it may lock its row: FOR NO KEY UPDATE.
      await core(tx, (db) => sql`select 1 from core.orgs where id = ${orgId} for no key update`.execute(db));
      await checkRoom(s, tx);
      await checkAgent(tx, input.agentId);
      return core(tx, (db) =>
        db
          .insertInto('core.phone_numbers')
          .values({
            id: newId('phoneNumber', s.now().getTime()),
            org_id: tx.orgId,
            agent_id: input.agentId ?? null,
            e164: input.phone,
            carrier: carrier.id,
            carrier_number_id: bought.numberId,
            credential_id: credential.id,
            trunk_id: trunk.id,
          })
          .returningAll()
          .executeTakeFirstOrThrow(),
      );
    });
  } catch (error) {
    await releaseQuietly(s, carrier, bought.numberId, input.phone);
    if (isUniqueViolation(error))
      throw new DomainError('conflict', 'That number is already in use on DevResponse Voice.');
    throw error;
  }
}

async function releaseQuietly(s: Services, carrier: Carrier, numberId: string, phone: string): Promise<void> {
  try {
    await carrier.releaseNumber(numberId);
  } catch (error) {
    // The number stays in the account, billed, until someone releases it by hand.
    s.logger.error('a number bought and not kept could not be released at the carrier: release it by hand', {
      carrier: carrier.id,
      carrier_number_id: numberId,
      last4: phone.slice(-4),
      error: error instanceof Error ? error.name : 'unknown',
    });
  }
}

/** Names the agent that answers a number from the next call on, or none (10.4 `PATCH /v1/numbers/{id}`). */
export async function assignNumber(tx: OrgTransaction, id: string, agentId: string | null): Promise<NumberRow> {
  await checkAgent(tx, agentId);
  const row = await core(tx, (db) =>
    db
      .updateTable('core.phone_numbers')
      .set({ agent_id: agentId })
      .where('id', '=', id)
      .returningAll()
      .executeTakeFirst(),
  );
  if (row === undefined) throw new DomainError('not_found', 'No number with that ID in this organization.');
  return row;
}

/** Releases a number at the carrier and account that hold it, then deletes its row (10.4). */
export async function releaseNumber(s: Services, orgId: string, id: string): Promise<void> {
  const row = await withOrg(s.db, orgId, (tx) =>
    core(tx, (db) => db.selectFrom('core.phone_numbers').selectAll().where('id', '=', id).executeTakeFirst()),
  );
  if (row === undefined) throw new DomainError('not_found', 'No number with that ID in this organization.');
  try {
    const credential = await domain(s, 'credentials').byId(row.credential_id as Credential['id']);
    if (credential === null) {
      // The organization removed the account that holds it: the number is theirs to release there.
      s.logger.warn('released a number whose carrier account was removed: only its row is deleted', { number: row.id });
    } else {
      const carrier = s.adapters.adapter('carrier.numbers', row.carrier, { credential });
      if (carrier === null) throw new DomainError('unavailable', "The carrier that holds this number isn't available.");
      try {
        await carrier.releaseNumber(row.carrier_number_id);
      } catch (error) {
        // Already gone at the carrier: nothing left to release.
        if (!(error instanceof VendorError && error.kind === 'not_found')) throw error;
      }
    }
  } catch (error) {
    throw carrierProblem(s, orgId, error, 'release that number');
  }
  await withOrg(s.db, orgId, (tx) =>
    core(tx, (db) => db.deleteFrom('core.phone_numbers').where('id', '=', row.id).execute()),
  );
}
