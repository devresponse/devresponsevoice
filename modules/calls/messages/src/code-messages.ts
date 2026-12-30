// One-time codes delivered for a system outside Voice, by text or automated call, and one-time links by
// email (contracts CodeMessageService, QUESTIONS.md Q280). Everything about one message is its `calls.code_messages` row.
//
// - `requestCodeMessage` (POST /v1/code-messages) checks the number and the daily limits, writes the row
//   with its words and code sealed, and queues `calls.code_message_send` in the same transaction.
// - The job marks the row `sending` in a transaction of its own before anything leaves, so a run that
//   dies halfway never sends twice: the next run finds it `sending` and fails it (`unknown_outcome`).
// - A text goes through the sms module as a verification text. Its later statuses, and the person's
//   answer, come back as the sms module's events (consumers.ts).
// - A call says who calls and why and waits for a key. The code is said only in the answer to the signed
//   keypress webhook (`carrierEvent`), so whatever answers and presses nothing never gets it.
//
// - An email goes through the email module, which keeps nothing of it, so nobody on the team can read the
//   link. The provider's failure is tried again (`calls.code_message_email`), since a second copy of an
//   email does no harm; after a crash the idempotency key prevents one where the provider takes keys.
//
// The sealed words go as soon as they aren't needed: when a text or an email has left, when a call is over, when a
// message fails. No log line carries a number, an address, the words
// or the code.

import {
  ApiProblem,
  env as apiKitEnv,
  domain,
  openRowSecret,
  type Services,
  sealRowSecret,
} from '@devresponse/voice-api-kit';
import {
  CARRIER_STATUS_URL_PARAMS,
  CODE_MESSAGES,
  type CodeCallEvent,
  type CodeCallLines,
  type CodeMessageChannel,
  type CodeMessageFailure,
  type CodeMessageReply,
  type CodeMessageService,
  type CodeMessageStatus,
  DomainError,
  type E164,
  E164Schema,
  type NumberGuard,
  normalizeEmailAddress,
  type OrgTransaction,
  PROBE_CALLS,
  type ProbeLanguage,
  SMS_CLAIM_CODE_SOURCE,
  VendorError,
  type VerifiedHook,
  type WebhookResponse,
} from '@devresponse/voice-contracts';
import { newId } from '@devresponse/voice-core';
import { type AllTables, inModule, withOrg, withPlatform } from '@devresponse/voice-db';
import { defineJob } from '@devresponse/voice-jobs';
import { type Selectable, sql, type Updateable } from 'kysely';
import { z } from 'zod';
import { type Db, scoped } from './db.ts';

type Row = Selectable<AllTables['calls.code_messages']>;
type Change = Updateable<AllTables['calls.code_messages']>;

const DAY_MS = 86_400_000;
const TABLE = 'calls.code_messages';

export interface CodeMessageJson {
  id: string;
  reference: string;
  channel: CodeMessageChannel;
  to: string;
  status: CodeMessageStatus;
  reason: CodeMessageFailure | null;
  reply: CodeMessageReply | null;
  replied_at: string | null;
  expires_at: string;
  created_at: string;
  updated_at: string;
}

export function codeMessageJson(row: Row): CodeMessageJson {
  return {
    id: row.id,
    reference: row.reference,
    channel: row.channel as CodeMessageChannel,
    to: row.to_e164 ?? row.to_email ?? '',
    status: row.status as CodeMessageStatus,
    reason: row.reason as CodeMessageFailure | null,
    reply: row.reply as CodeMessageReply | null,
    replied_at: row.replied_at?.toISOString() ?? null,
    expires_at: row.expires_at.toISOString(),
    created_at: row.created_at.toISOString(),
    updated_at: row.updated_at.toISOString(),
  };
}

// Asking ---------------------------------------------------------------------------------------------

export interface CodeMessageRequest {
  reference: string;
  channel: CodeMessageChannel;
  to: string;
  code?: string | undefined;
  subject?: string | undefined;
  text: string;
  language: ProbeLanguage;
  expiresInSeconds: number;
}

const invalid = (detail: string) => new DomainError('invalid_input', detail);

/** Checks what the channel needs, and answers the recipient as it is kept. */
function checkRequest(input: CodeMessageRequest): string {
  const { channel, code, subject, text } = input;
  if (channel === 'email') {
    const address = normalizeEmailAddress(input.to);
    if (address === null) throw invalid('Give an email address, such as name@example.com.');
    if (subject === undefined || subject.trim() === '') throw invalid('An email needs a subject.');
    if (code !== undefined) throw invalid('An email takes no code: put a one-time link in its text.');
    return address;
  }
  if (!E164Schema.safeParse(input.to).success) throw invalid('Give an E.164 number, such as +15145550100.');
  if (subject !== undefined) throw invalid('Only an email has a subject.');
  if (code === undefined) throw invalid('A text or a call needs the code.');
  if (text.length > CODE_MESSAGES.MAX_TEXT_CHARS) {
    throw invalid(`The words of a text or a call have at most ${CODE_MESSAGES.MAX_TEXT_CHARS} characters.`);
  }
  if (input.expiresInSeconds > CODE_MESSAGES.EXPIRES_MAX_SECONDS) {
    throw invalid(`A code works for at most ${CODE_MESSAGES.EXPIRES_MAX_SECONDS} seconds.`);
  }
  if (channel === 'text' && !text.includes(code)) throw invalid('The text must have the code in it.');
  if (channel === 'call' && text.replace(/\D/g, '').includes(code)) {
    throw invalid('The words of a call must not have the code in them.');
  }
  return input.to;
}

/** Writes and queues a message, or answers the one this reference already has. */
export async function requestCodeMessage(
  s: Services,
  tx: OrgTransaction,
  input: CodeMessageRequest,
  numberGuard: NumberGuard,
): Promise<CodeMessageJson> {
  const to = checkRequest(input);
  const now = s.now();
  const earlier = await scoped(tx, async (db) => {
    // One at a time per organization, so two requests at once can't both pass the limits or the reference.
    await sql`select pg_advisory_xact_lock(hashtextextended(${`code_messages:${tx.orgId}`}, 0))`.execute(db);
    return db
      .selectFrom('calls.code_messages')
      .selectAll()
      .where('org_id', '=', tx.orgId)
      .where('reference', '=', input.reference)
      .executeTakeFirst();
  });
  if (earlier !== undefined) {
    if (earlier.channel !== input.channel || (earlier.to_e164 ?? earlier.to_email) !== to) {
      throw new DomainError('conflict', 'This reference belongs to a message to another recipient or channel.');
    }
    return codeMessageJson(earlier);
  }

  const isEmail = input.channel === 'email';
  if (!isEmail) {
    const number = to as E164;
    const refused = numberGuard(number);
    if (refused !== null) throw notCallable(refused);
    const consent = domain(s, 'consent');
    if ((await consent.doNotCall(tx, number)) !== null) throw notCallable('do_not_call');
    if (await consent.optedOut(tx, number)) throw notCallable('opted_out');
  }

  const id = newId('codeMessage');
  const sealed = Buffer.from(
    await sealRowSecret(
      domain(s, 'keys'),
      { table: TABLE, id },
      JSON.stringify({ text: input.text, code: input.code, subject: input.subject } satisfies Words),
    ),
  );
  const row = await scoped(tx, async (db) => {
    const today = await db
      .selectFrom('calls.code_messages')
      .select((eb) => [
        eb.fn.countAll<string>().as('all'),
        eb.fn
          .countAll<string>()
          .filterWhere(isEmail ? 'to_email' : 'to_e164', '=', to)
          .as('here'),
      ])
      .where('org_id', '=', tx.orgId)
      .where('channel', isEmail ? '=' : '<>', 'email')
      .where('created_at', '>', new Date(now.getTime() - DAY_MS))
      .executeTakeFirstOrThrow();
    const [here, all] = isEmail
      ? [CODE_MESSAGES.EMAILS_PER_ADDRESS_PER_DAY, CODE_MESSAGES.EMAILS_PER_ORG_PER_DAY]
      : [CODE_MESSAGES.PER_NUMBER_PER_DAY, CODE_MESSAGES.PER_ORG_PER_DAY];
    if (Number(today.here) >= here || Number(today.all) >= all) {
      throw new ApiProblem('rate_limited', { detail: 'Too many code messages in the last 24 hours.' });
    }
    return db
      .insertInto('calls.code_messages')
      .values({
        id,
        org_id: tx.orgId,
        reference: input.reference,
        channel: input.channel,
        ...(isEmail ? { to_email: to } : { to_e164: to }),
        language: input.language,
        sealed,
        expires_at: new Date(now.getTime() + input.expiresInSeconds * 1_000),
        created_at: now,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
  });
  await scoped(tx, () =>
    s.jobs.send(isEmail ? codeMessageEmailJob : codeMessageSendJob, { orgId: tx.orgId, messageId: id }, { tx }),
  );
  return codeMessageJson(row);
}

function notCallable(reason: string): ApiProblem {
  return new ApiProblem('not_callable', { reason, detail: `This number may not be reached: ${reason}.` });
}

// Reading --------------------------------------------------------------------------------------------

export async function requireCodeMessage(tx: OrgTransaction, id: string): Promise<CodeMessageJson> {
  const row = await scoped(tx, (db) =>
    db
      .selectFrom('calls.code_messages')
      .selectAll()
      .where('org_id', '=', tx.orgId)
      .where('id', '=', id)
      .executeTakeFirst(),
  );
  if (row === undefined) throw new DomainError('not_found', 'There is no such code message.');
  return codeMessageJson(row);
}

/** Where a page ended: the last message's `updated_at`, to the microsecond, and its ID. */
export interface CodeMessagePosition {
  updatedAt: string;
  id: string;
}

/** The organization's messages, the longest unchanged first. */
export async function listCodeMessages(
  tx: OrgTransaction,
  query: { updatedSince?: Date; limit: number; after?: CodeMessagePosition },
): Promise<{ items: CodeMessageJson[]; next: CodeMessagePosition | null }> {
  const rows = await scoped(tx, (db) => {
    let select = db
      .selectFrom('calls.code_messages')
      .selectAll()
      .select(sql<string>`to_char(updated_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`.as('position'))
      .where('org_id', '=', tx.orgId);
    if (query.updatedSince !== undefined) select = select.where('updated_at', '>=', query.updatedSince);
    const after = query.after;
    if (after !== undefined) {
      select = select.where(sql<boolean>`(updated_at, id) > (${after.updatedAt}::timestamptz, ${after.id})`);
    }
    return select
      .orderBy('updated_at')
      .orderBy('id')
      .limit(query.limit + 1)
      .execute();
  });
  const page = rows.slice(0, query.limit);
  const last = page[page.length - 1];
  return {
    items: page.map(codeMessageJson),
    next: rows.length > query.limit && last !== undefined ? { updatedAt: last.position, id: last.id } : null,
  };
}

// Delivering -----------------------------------------------------------------------------------------

/** What Voice itself says on a code call. The caller's own words come first. */
const SAYS = {
  en: {
    and: ' and ',
    keys: 'Press 1 to hear the code. If this is not for you, press 9.',
    code: (code: string) => `The code is ${code}. Again, the code is ${code}.`,
    warn: 'Never tell it to anyone who calls you. Goodbye.',
    refused: 'Thank you. We did not give out the code. Goodbye.',
    expired: 'This code no longer works. Goodbye.',
  },
  fr: {
    and: ' et ',
    keys: 'Appuyez sur le 1 pour entendre le code. Si cela ne vous concerne pas, appuyez sur le 9.',
    code: (code: string) => `Le code est ${code}. Je répète, le code est ${code}.`,
    warn: 'Ne le donnez jamais à une personne qui vous appelle. Au revoir.',
    refused: "Merci. Nous n'avons pas donné le code. Au revoir.",
    expired: 'Ce code ne fonctionne plus. Au revoir.',
  },
} as const satisfies Record<ProbeLanguage, unknown>;

/**
 * Free words as lines a carrier may say (ProbeLineSchema): marks it can't say are left out, and a long
 * text is cut between words.
 */
export function spokenLines(text: string, language: ProbeLanguage): CodeCallLines {
  const words = text
    .normalize('NFC')
    .replace(/&/g, SAYS[language].and)
    .replace(/[^\p{L}\p{N} .,?!'’:-]+/gu, ' ')
    .split(' ')
    .filter((word) => word !== '');
  const lines: string[] = [];
  let line = '';
  for (const word of words.map((one) => one.slice(0, PROBE_CALLS.MAX_LINE_CHARS))) {
    if (line !== '' && line.length + 1 + word.length > PROBE_CALLS.MAX_LINE_CHARS) {
      lines.push(line);
      line = word;
    } else line = line === '' ? word : `${line} ${word}`;
  }
  if (line !== '') lines.push(line);
  return lines.map((one) => ({ text: one, language }));
}

function prompt(row: Row, text: string): CodeCallLines {
  const language = row.language as ProbeLanguage;
  return [...spokenLines(text, language), { text: SAYS[language].keys, language }];
}

/** What is sealed in the row. */
interface Words {
  text: string;
  code?: string | undefined;
  subject?: string | undefined;
}

async function open(s: Services, row: Row): Promise<Words> {
  if (row.sealed === null) throw new Error(`the words of ${row.id} are gone`);
  return JSON.parse(await openRowSecret(domain(s, 'keys'), { table: TABLE, id: row.id }, row.sealed));
}

/** Changes a message only while it is in one of these states, and answers whether it was. */
async function change(db: Db, id: string, from: CodeMessageStatus[], set: Change): Promise<boolean> {
  const done = await db
    .updateTable('calls.code_messages')
    .set(set)
    .where('id', '=', id)
    .where('status', 'in', from)
    .executeTakeFirst();
  return done.numUpdatedRows > 0n;
}

const failed = (reason: CodeMessageFailure): Change => ({ status: 'failed', reason, sealed: null });

export class PostgresCodeMessageService implements CodeMessageService {
  readonly #s: Services;
  readonly #origin: () => string | undefined;

  /** `publicOrigin` is for tests, null for a server without one; the server's is VOICE_PUBLIC_ORIGIN. */
  constructor(services: Services, options: { publicOrigin?: string | null } = {}) {
    this.#s = services;
    const { publicOrigin } = options;
    this.#origin = () =>
      publicOrigin === undefined ? apiKitEnv.read().VOICE_PUBLIC_ORIGIN : (publicOrigin ?? undefined);
  }

  /** A code call's webhook, with the message's ID, which the carrier's signature covers. */
  #hookUrl(origin: string, carrier: string, routeToken: string, kind: 'code-key' | 'call-status', id: string): string {
    const path = `/hooks/${encodeURIComponent(carrier)}/${encodeURIComponent(routeToken)}/${kind}`;
    const url = new URL(path, origin);
    url.searchParams.set(CARRIER_STATUS_URL_PARAMS.code, id);
    return url.href;
  }

  async deliver(orgId: string, id: string, options: { lastAttempt?: boolean } = {}): Promise<void> {
    const s = this.#s;
    const row = await withOrg(s.db, orgId, (tx) =>
      scoped(tx, async (db) => {
        const found = await db
          .selectFrom('calls.code_messages')
          .selectAll()
          .where('id', '=', id)
          .forUpdate()
          .executeTakeFirst();
        // An email that didn't leave is tried again.
        const again = found?.status === 'sending' && found.channel === 'email';
        if (found?.status === 'sending' && !again) await change(db, id, ['sending'], failed('unknown_outcome'));
        if (found === undefined || (found.status !== 'queued' && !again)) return null;
        if (found.expires_at <= s.now()) {
          await change(db, id, ['queued', 'sending'], failed('expired'));
          return null;
        }
        await change(db, id, ['queued'], { status: 'sending' });
        return found;
      }),
    );
    if (row === null) return;
    let reason: CodeMessageFailure | null;
    if (row.channel === 'email') reason = await this.#email(row, options.lastAttempt === true);
    else reason = row.channel === 'text' ? await this.#text(row) : await this.#call(row);
    s.logger.info('code_message.handed_over', { orgId, code_message_id: id, channel: row.channel, reason });
  }

  /** Texts it, in one transaction with the sms module's own row. */
  async #text(row: Row): Promise<CodeMessageFailure | null> {
    const s = this.#s;
    const { text } = await open(s, row);
    return withOrg(s.db, row.org_id, async (tx) => {
      const sent = await domain(s, 'sms').send(tx, {
        to: row.to_e164 as E164,
        body: text,
        kind: 'verification',
        source: { module: SMS_CLAIM_CODE_SOURCE, id: row.id },
      });
      const reason = sent.status === 'failed' ? sent.reason : null;
      await scoped(tx, (db) =>
        change(db, row.id, ['sending'], {
          ...(reason === null ? { status: 'sent', sealed: null } : failed(reason)),
          sms_message_id: sent.messageId,
        }),
      );
      return reason;
    });
  }

  /** Emails it. Throws what the provider threw, for the job to try again, unless this is the last attempt. */
  async #email(row: Row, lastAttempt: boolean): Promise<CodeMessageFailure | null> {
    const s = this.#s;
    const { text, subject } = await open(s, row);
    let reason: CodeMessageFailure | null = null;
    try {
      const sent = await domain(s, 'email').sendUnrecorded(row.org_id, {
        to: row.to_email ?? '',
        subject: subject ?? '',
        text,
        tag: 'code_message',
        idempotencyKey: `calls.code_message_email:${row.id}`,
      });
      if (sent.status === 'failed') reason = sent.reason === 'refused' ? 'carrier_error' : sent.reason;
    } catch (error) {
      if (!lastAttempt) throw error;
      reason = 'carrier_error';
    }
    await withOrg(s.db, row.org_id, (tx) =>
      scoped(tx, (db) =>
        change(db, row.id, ['sending'], reason === null ? { status: 'sent', sealed: null } : failed(reason)),
      ),
    );
    return reason;
  }

  /** Places the call from the organization's number, through the carrier and account that hold it. */
  async #call(row: Row): Promise<CodeMessageFailure | null> {
    const s = this.#s;
    const fail = async (reason: CodeMessageFailure) => {
      await withOrg(s.db, row.org_id, (tx) => scoped(tx, (db) => change(db, row.id, ['sending'], failed(reason))));
      return reason;
    };
    const { text } = await open(s, row);
    const number = await withOrg(s.db, row.org_id, (tx) =>
      scoped(tx, (db) =>
        db
          .selectFrom('core.phone_numbers')
          .select(['e164', 'carrier', 'credential_id'])
          .where('org_id', '=', row.org_id)
          .where('released_at', 'is', null)
          .where(sql<boolean>`'voice' = any(capabilities)`)
          .orderBy('created_at')
          .orderBy('id')
          .executeTakeFirst(),
      ),
    );
    if (number === undefined) return fail('no_sender');
    const credential = await domain(s, 'credentials')
      .byId(number.credential_id)
      .catch(() => null);
    const carrier = credential === null ? null : s.adapters.adapter('carrier', number.carrier, { credential });
    const origin = this.#origin();
    if (credential === null || carrier?.placeCodeCall === undefined || origin === undefined) {
      s.logger.warn('code_message.cannot_call', {
        orgId: row.org_id,
        code_message_id: row.id,
        carrier: number.carrier,
        has_public_origin: origin !== undefined,
      });
      return fail('carrier_unavailable');
    }
    // Kept before the call, since its first webhook can come before the carrier's answer.
    await withOrg(s.db, row.org_id, (tx) =>
      scoped(tx, (db) => change(db, row.id, ['sending'], { credential_id: credential.id })),
    );
    const hook = (kind: 'code-key' | 'call-status') =>
      this.#hookUrl(origin, number.carrier, credential.routeToken, kind, row.id);
    let carrierCallId: string;
    try {
      ({ carrierCallId } = await carrier.placeCodeCall({
        from: number.e164 as E164,
        to: row.to_e164 as E164,
        prompt: prompt(row, text),
        keyUrl: hook('code-key'),
        statusUrl: hook('call-status'),
      }));
    } catch (error) {
      s.logger.warn('code_message.call_failed', {
        orgId: row.org_id,
        code_message_id: row.id,
        carrier: number.carrier,
        error: error instanceof VendorError ? `VendorError ${error.kind}` : 'unknown',
      });
      return fail('carrier_error');
    }
    await withOrg(s.db, row.org_id, (tx) =>
      scoped(tx, async (db) => {
        await db
          .updateTable('calls.code_messages')
          .set({ carrier_call_id: carrierCallId })
          .where('id', '=', row.id)
          .execute();
        await change(db, row.id, ['sending'], { status: 'sent' });
      }),
    );
    return null;
  }

  async carrierEvent(input: {
    carrier: string;
    hook: VerifiedHook;
    event: CodeCallEvent;
  }): Promise<WebhookResponse | null> {
    const s = this.#s;
    const { hook, event } = input;
    const id = hook.query[CARRIER_STATUS_URL_PARAMS.code] ?? '';
    const row = await withPlatform(s.db, (tx) =>
      inModule(tx, 'calls', (db) =>
        db.selectFrom('calls.code_messages').selectAll().where('id', '=', id).executeTakeFirst(),
      ),
    );
    // The `code` parameter alone proves nothing: the webhook must be of the account the call was placed
    // with, and of that call once its ID is known (as an Out-B leg's status, Q174).
    if (
      row === undefined ||
      row.channel !== 'call' ||
      row.credential_id !== hook.credential.id ||
      (row.carrier_call_id !== null && row.carrier_call_id !== event.carrierCallId)
    ) {
      s.logger.warn('code_message.webhook_not_ours', { adapter: input.carrier, event_id: hook.eventId });
      return null;
    }
    if (event.type === 'code.key') return this.#key(row, hook, event.key);
    const reasons: Partial<Record<typeof event.status, CodeMessageFailure>> = {
      completed: 'not_heard',
      busy: 'busy',
      no_answer: 'no_answer',
      failed: 'call_failed',
      canceled: 'call_failed',
    };
    const reason = reasons[event.status];
    if (reason === undefined) return null;
    await withOrg(s.db, row.org_id, (tx) =>
      scoped(tx, async (db) => {
        // A call whose code was heard, or that was refused, only loses its sealed words.
        if (await change(db, row.id, ['sending', 'sent'], failed(reason))) return;
        await change(db, row.id, ['delivered'], { sealed: null });
      }),
    );
    return null;
  }

  async #key(row: Row, hook: VerifiedHook, key: string): Promise<WebhookResponse | null> {
    const s = this.#s;
    const carrier = s.adapters.adapter('carrier', hook.adapter, { credential: hook.credential });
    if (carrier?.codeCallReply === undefined) return null;
    const language = row.language as ProbeLanguage;
    const say = SAYS[language];
    const reply = (texts: string[]) =>
      carrier.codeCallReply?.({ lines: texts.map((text) => ({ text, language })), keyUrl: null }) ?? null;
    if (key === '9') {
      await withOrg(s.db, row.org_id, (tx) =>
        scoped(tx, (db) =>
          change(db, row.id, ['sending', 'sent'], { ...failed('refused'), reply: 'no', replied_at: hook.receivedAt }),
        ),
      );
      return reply([say.refused]);
    }
    if (row.sealed === null || row.expires_at <= s.now()) return reply([say.expired]);
    const { text, code } = await open(s, row);
    if (code === undefined) throw new Error(`the call ${row.id} has no code`);
    if (key !== '1') {
      const origin = this.#origin();
      const keyUrl =
        origin === undefined
          ? null
          : this.#hookUrl(origin, hook.adapter, hook.credential.routeToken, 'code-key', row.id);
      return carrier.codeCallReply({ lines: prompt(row, text), keyUrl });
    }
    // The carrier may ask twice for one key, so a code already said is said again.
    await withOrg(s.db, row.org_id, (tx) =>
      scoped(tx, (db) => change(db, row.id, ['sending', 'sent'], { status: 'delivered' })),
    );
    return reply([say.code([...code].join(', ')), say.warn]);
  }

  async textStatus(tx: OrgTransaction, smsMessageId: string, status: string): Promise<void> {
    if (status !== 'delivered' && status !== 'undelivered' && status !== 'failed') return;
    await scoped(tx, (db) =>
      db
        .updateTable('calls.code_messages')
        .set(status === 'delivered' ? { status } : failed('undelivered'))
        .where('org_id', '=', tx.orgId)
        .where('sms_message_id', '=', smsMessageId)
        .where('status', '=', 'sent')
        .execute(),
    );
  }

  async textReceived(tx: OrgTransaction, from: string, body: string, at: Date): Promise<void> {
    const last = await scoped(tx, (db) =>
      db
        .selectFrom('calls.code_messages')
        .select(['id', 'reply'])
        .where('org_id', '=', tx.orgId)
        .where('channel', '=', 'text')
        .where('to_e164', '=', from)
        .where('sms_message_id', 'is not', null)
        .where('created_at', '<=', at)
        .orderBy('created_at', 'desc')
        .limit(1)
        .executeTakeFirst(),
    );
    if (last === undefined) return;
    const word = body
      .normalize('NFC')
      .replace(/[^\p{L}]/gu, '')
      .toUpperCase();
    let reply: CodeMessageReply | null = word === 'NO' || word === 'NON' ? 'no' : null;
    // The sms module decides what opts out and records it before it says that a text came.
    if (reply === null && (await domain(this.#s, 'consent').optedOut(tx, from as E164))) reply = 'stop';
    if (reply === null || reply === last.reply) return;
    await scoped(tx, (db) =>
      db.updateTable('calls.code_messages').set({ reply, replied_at: at }).where('id', '=', last.id).execute(),
    );
  }
}

// Jobs -----------------------------------------------------------------------------------------------

/** Two more tries, for a run that died: each finds the message `queued`, or fails it without sending. */
export const codeMessageSendJob = defineJob({
  name: 'calls.code_message_send',
  data: z.strictObject({ orgId: z.string().min(1), messageId: z.string().min(1) }),
  retry: { limit: 2, delaySeconds: 5, backoff: false, maxDelaySeconds: 5 },
  timeoutSeconds: 60,
  async run(job) {
    await domain(job.services as Services, 'codeMessages').deliver(job.data.orgId, job.data.messageId);
  },
});

const EMAIL_RETRIES = 10;

/** An email that the provider doesn't take now is tried for about five hours, but never past its expiry. */
export const codeMessageEmailJob = defineJob({
  name: 'calls.code_message_email',
  data: z.strictObject({ orgId: z.string().min(1), messageId: z.string().min(1) }),
  retry: { limit: EMAIL_RETRIES, delaySeconds: 60, backoff: true, maxDelaySeconds: 3_600 },
  timeoutSeconds: 120,
  async run(job) {
    await domain(job.services as Services, 'codeMessages').deliver(job.data.orgId, job.data.messageId, {
      lastAttempt: job.attempt > EMAIL_RETRIES,
    });
  },
});

/** Deletes messages past CODE_MESSAGES.KEEP_DAYS, and the sealed words of any whose code is long dead. */
export async function purgeCodeMessages(s: Pick<Services, 'db' | 'now' | 'logger'>): Promise<void> {
  const now = s.now().getTime();
  const gone = await withPlatform(s.db, (tx) =>
    inModule(tx, 'calls', async (db) => {
      await db
        .updateTable('calls.code_messages')
        .set({ sealed: null })
        .where('sealed', 'is not', null)
        .where('expires_at', '<', new Date(now - DAY_MS))
        .execute();
      return db
        .deleteFrom('calls.code_messages')
        .where('created_at', '<', new Date(now - CODE_MESSAGES.KEEP_DAYS * DAY_MS))
        .executeTakeFirst();
    }),
  );
  if (gone.numDeletedRows > 0n) s.logger.info('old code messages purged', { messages: Number(gone.numDeletedRows) });
}
