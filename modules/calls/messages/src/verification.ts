// Caller verification (W1-APPT; design 10.3 verifyCaller, 10.2 keypad, IN-5, OUT-6, 11.3; contracts
// CallerVerification, QUESTIONS.md Q21, Q131, Q134, Q199, Q202, Q237, Q239, Q247), in the calls
// module. A call's state is in `calls.verifications` and `calls.verified_contacts`, which go with the
// call; a contact's PIN and its lock in `calls.contact_pins`; the times codes were texted in
// `calls.verification_codes`. A PIN is kept only as a slow hash and a code only as a hash (secrets.ts).
// Every method runs as the calls module (db.ts); an appointment's owner is read through the
// contracts' AppointmentService (`get`), never from the appointments schema.
//
// A code goes out from the organization's number on the call, through the carrier that holds the
// number (`core.phone_numbers.carrier`), bound with the credential of the account that holds it
// (`core.phone_numbers.credential_id`, read with `byId`): never the active `carrier` adapter, never
// `credentialFor`. When that carrier or account can't be used, verifyCaller answers `unavailable`, and
// the text never moves to another carrier or account (review items 64, 65).

import {
  CALLER_VERIFICATION,
  CARRIER_STATUS_URL_PARAMS,
  type CallContext,
  CallerPinSchema,
  type CallerVerification,
  type CallId,
  type CallVerificationState,
  type ContactId,
  DomainError,
  type E164,
  type NumberGuard,
  type OrgTransaction,
  type PendingVerification,
  paidBy,
  VERIFY_CALLER_METHODS,
  type VerifiedContact,
  type VerifyCallerInput,
  type VerifyCallerMethod,
  type VerifyCallerOutput,
  verifyMethodAllowed,
} from '@devresponse/voice-contracts';
import type { AllTables } from '@devresponse/voice-db';
import { sql, type Updateable } from 'kysely';
import { callsDb, type Db, requireSameOrg, scoped } from './db.ts';
import type { MessageDeps } from './deps.ts';
import { codeMatches, hashCode, hashPin, newTextCode, PIN_HASH_LOG2_N, pinMatches } from './secrets.ts';

type CallVerificationsTable = AllTables['calls.verifications'];

/** The attempts per call the contract reads (contracts QUESTIONS.md Q131). */
export const ATTEMPTS_PER_CALL = 3;

export interface VerificationOptions {
  deps: MessageDeps;
  /**
   * The outbound number guard (W2-RULES; 11.2 step 2). The server passes the contracts'
   * `referenceNumberGuard` until W2-RULES's guard replaces it (QUESTIONS.md Q16).
   */
  numberGuard: NumberGuard;
  /**
   * The platform's public origin (`VOICE_PUBLIC_ORIGIN`), for each code text's status webhook
   * (contracts Q265). Without it codes still go out, with no status URL, and a warning is logged once.
   */
  publicOrigin?: string | undefined;
  /** Checks one call may start (CallerVerificationOptions; contracts Q131). Default ATTEMPTS_PER_CALL. */
  attemptsPerCall?: number;
  /** scrypt's cost for new PINs, as log2 N (secrets.ts). Default PIN_HASH_LOG2_N. */
  pinHashLog2N?: number;
  /** Makes each texted code. Default: six random digits. */
  codes?: () => string;
}

/** The message a code goes out in. The code is the only digits in it. */
export function codeText(code: string): string {
  return `Your verification code is ${code}. Read it back to the assistant on the call.`;
}

interface CallRow {
  org_id: string;
  call_id: string;
  attempts_left: number;
  subject_confirmed: boolean;
  proof: string | null;
  pending_method: string | null;
  pending_contact_id: string | null;
  pending_since: Date | null;
  pending_code_hash: string | null;
}

interface Whom {
  contactId: ContactId;
  phone: E164;
}

export class PostgresCallerVerification implements CallerVerification {
  readonly #deps: MessageDeps;
  readonly #numberGuard: NumberGuard;
  readonly #attemptsPerCall: number;
  readonly #codes: () => string;
  readonly #publicOrigin: string | undefined;
  #warnedNoOrigin = false;

  constructor(options: VerificationOptions) {
    const attempts = options.attemptsPerCall ?? ATTEMPTS_PER_CALL;
    if (!Number.isInteger(attempts) || attempts < 0)
      throw new RangeError('attemptsPerCall is a whole number, 0 or more');
    this.#deps = options.deps;
    this.#numberGuard = options.numberGuard;
    this.#attemptsPerCall = attempts;
    this.#codes = options.codes ?? newTextCode;
    this.#publicOrigin = options.publicOrigin === undefined ? undefined : withoutTrailingSlashes(options.publicOrigin);
    this.pinHashLog2N = options.pinHashLog2N ?? PIN_HASH_LOG2_N;
  }

  /** scrypt's cost for PINs set through `setContactPin` with this service. */
  readonly pinHashLog2N: number;

  verify(tx: OrgTransaction, ctx: CallContext, input: VerifyCallerInput): Promise<VerifyCallerOutput> {
    return scoped(tx, () => this.#verify(tx, ctx, input));
  }

  submitKeypad(tx: OrgTransaction, ctx: CallContext, digits: string): Promise<VerifyCallerOutput> {
    return scoped(tx, () => this.#submitKeypad(tx, ctx, digits));
  }

  state(tx: OrgTransaction, callId: CallId): Promise<CallVerificationState> {
    return scoped(tx, () => this.#state(tx, callId));
  }

  async #verify(tx: OrgTransaction, ctx: CallContext, input: VerifyCallerInput): Promise<VerifyCallerOutput> {
    requireSameOrg(tx, ctx);
    // 1. The method, 2. the value.
    if (!verifyMethodAllowed(ctx, input.method)) throw new DomainError('not_allowed', methodRefusal(ctx, input.method));
    if (input.method === 'pin' && input.value !== undefined) {
      throw new DomainError(
        'invalid_input',
        'A PIN is typed on the keypad, never passed as value. Call verifyCaller with pin and no value.',
      );
    }
    if (input.method === 'confirm_subject' && input.value === undefined) {
      throw new DomainError('invalid_input', "Pass the person's own words confirming who they are as value.");
    }
    // 3. Whom.
    const whom = await this.#whom(tx, ctx, input.appointment_id);
    const db = callsDb(tx);
    const call = await this.#lockCall(db, tx, ctx.callId);
    const answer = (status: VerifyCallerOutput['status'], attemptsLeft = call.attempts_left): VerifyCallerOutput => ({
      status,
      attempts_left: attemptsLeft,
    });
    const verified = await this.#verified(db, tx, ctx.callId);
    if (verifiedOn(verified, whom.contactId, ctx.direction)) return answer('verified');
    const now = this.#deps.now();

    if (input.method === 'confirm_subject') {
      await this.#markVerified(db, tx, ctx.callId, whom.contactId, 'confirm_subject', now);
      await this.#update(db, tx, ctx.callId, { subject_confirmed: true, proof: input.value ?? null });
      return answer('verified');
    }

    if (input.method === 'pin') {
      const pin = await db
        .selectFrom('calls.contact_pins')
        .select(['locked_at'])
        .where('org_id', '=', tx.orgId)
        .where('contact_id', '=', whom.contactId)
        .executeTakeFirst();
      if (pin === undefined) {
        throw new DomainError('not_allowed', 'There is no PIN on file for this person. Use text_code.');
      }
      if (pin.locked_at !== null) {
        throw new DomainError(
          'not_allowed',
          "This person's PIN is locked after too many wrong entries, until the staff set a new one. Use text_code, or offer to take a message.",
        );
      }
      if (call.attempts_left === 0) return answer('not_verified', 0);
      await this.#update(db, tx, ctx.callId, {
        attempts_left: call.attempts_left - 1,
        pending_method: 'pin',
        pending_contact_id: whom.contactId,
        pending_since: now,
        pending_code_hash: null,
      });
      return answer('awaiting_keypad', call.attempts_left - 1);
    }

    if (input.value === undefined) return this.#sendCode(tx, ctx, call, whom, now);

    // A code read back: only against the code waiting for this contact; spent either way.
    if (
      call.pending_method !== 'text_code' ||
      call.pending_contact_id !== whom.contactId ||
      call.pending_code_hash === null
    ) {
      throw new DomainError(
        'invalid_input',
        'No code is waiting for this person. Call verifyCaller with text_code and no value to send one.',
      );
    }
    const matches = codeMatches(input.value, call.pending_code_hash);
    await this.#update(db, tx, ctx.callId, clearedPending());
    if (!matches) return answer('not_verified');
    await this.#markVerified(db, tx, ctx.callId, whom.contactId, 'text_code', now);
    return answer('verified');
  }

  async #submitKeypad(tx: OrgTransaction, ctx: CallContext, digits: string): Promise<VerifyCallerOutput> {
    requireSameOrg(tx, ctx);
    if (!/^[0-9]*$/.test(digits)) {
      throw new DomainError('invalid_input', 'Keypad digits are 0-9 only, without the closing #.');
    }
    const db = callsDb(tx);
    const call = await db
      .selectFrom('calls.verifications')
      .selectAll()
      .where('org_id', '=', tx.orgId)
      .where('call_id', '=', ctx.callId)
      .forUpdate()
      .executeTakeFirst();
    if (call === undefined || call.pending_method !== 'pin' || call.pending_contact_id === null) {
      throw new DomainError(
        'conflict',
        'No keypad check is waiting on this call. Start one with verifyCaller and pin.',
      );
    }
    const contactId = call.pending_contact_id;
    await this.#update(db, tx, ctx.callId, clearedPending());
    const pin = await db
      .selectFrom('calls.contact_pins')
      .select(['pin_hash', 'locked_at', 'wrong_entries'])
      .where('org_id', '=', tx.orgId)
      .where('contact_id', '=', contactId)
      .forUpdate()
      .executeTakeFirst();
    // A PIN locked since the check started is refused even for the right digits.
    const matches =
      pin !== undefined && pin.locked_at === null && digits.length > 0 && (await pinMatches(digits, pin.pin_hash));
    const now = this.#deps.now();
    if (pin !== undefined && matches) {
      await db
        .updateTable('calls.contact_pins')
        .set({ wrong_entries: 0 })
        .where('org_id', '=', tx.orgId)
        .where('contact_id', '=', contactId)
        .execute();
      await this.#markVerified(db, tx, ctx.callId, contactId, 'pin', now);
    } else if (pin !== undefined && digits.length > 0) {
      const wrong = pin.wrong_entries + 1;
      await db
        .updateTable('calls.contact_pins')
        .set({
          wrong_entries: wrong,
          locked_at: pin.locked_at ?? (wrong >= CALLER_VERIFICATION.PIN_LOCK_AFTER_WRONG_ENTRIES ? now : null),
        })
        .where('org_id', '=', tx.orgId)
        .where('contact_id', '=', contactId)
        .execute();
    }
    return { status: matches ? 'verified' : 'not_verified', attempts_left: call.attempts_left };
  }

  async #state(tx: OrgTransaction, callId: CallId): Promise<CallVerificationState> {
    const db = callsDb(tx);
    const call = await db
      .selectFrom('calls.verifications')
      .selectAll()
      .where('org_id', '=', tx.orgId)
      .where('call_id', '=', callId)
      .executeTakeFirst();
    if (call === undefined) {
      return { callId, verified: [], subjectConfirmed: false, pending: null, attemptsLeft: this.#attemptsPerCall };
    }
    let pending: PendingVerification | null = null;
    if (call.pending_method !== null && call.pending_contact_id !== null && call.pending_since !== null) {
      pending = {
        method: call.pending_method as PendingVerification['method'],
        contactId: call.pending_contact_id,
        since: call.pending_since,
      };
    }
    return {
      callId,
      verified: await this.#verified(db, tx, callId),
      subjectConfirmed: call.subject_confirmed,
      pending,
      attemptsLeft: call.attempts_left,
    };
  }

  /**
   * text_code without a value: the opt-out, the number guard, the cap over all calls and the
   * organization's limits, in the contract's order, then the call's attempts; then the text, through
   * the carrier and account that hold the organization's number. Nothing is stored unless it went out.
   */
  async #sendCode(
    tx: OrgTransaction,
    ctx: CallContext,
    call: CallRow,
    whom: Whom,
    now: Date,
  ): Promise<VerifyCallerOutput> {
    const db = callsDb(tx);
    if (await this.#deps.consent().optedOut(tx, whom.phone)) {
      throw new DomainError(
        'not_allowed',
        'This person asked not to be contacted, so no code can be texted. Use pin if the keypad works, or offer to take a message.',
      );
    }
    if (this.#numberGuard(whom.phone) !== null) {
      throw new DomainError(
        'not_allowed',
        "A code can't be texted to this person's number on file. Use pin if the keypad works, or offer to take a message.",
      );
    }
    // Two calls for one contact at once can't both take the last text the cap allows.
    await sql`select pg_advisory_xact_lock(hashtextextended(${`calls.verification_codes:${tx.orgId}:${whom.contactId}`}, 0))`.execute(
      db,
    );
    const since = new Date(now.getTime() - CALLER_VERIFICATION.TEXT_CODES_WINDOW_MS);
    const recent = await db
      .selectFrom('calls.verification_codes')
      .select((eb) => eb.fn.countAll<string>().as('n'))
      .where('org_id', '=', tx.orgId)
      .where('contact_id', '=', whom.contactId)
      .where('sent_at', '>', since)
      .executeTakeFirstOrThrow();
    if (Number(recent.n) >= CALLER_VERIFICATION.TEXT_CODES_PER_CONTACT) {
      throw new DomainError(
        'unavailable',
        'Too many codes were texted to this person today. Use pin if the keypad works, or offer to take a message.',
      );
    }
    const sender = await this.#sender(tx, ctx);
    const check = await this.#deps.limits().checkUse(tx, { kind: 'text_segment', paidBy: sender.paidBy });
    if (!check.allowed) throw cantText();
    if (call.attempts_left === 0) return { status: 'not_verified', attempts_left: 0 };

    const code = this.#codes();
    let sent: { id: string; segments: number | null };
    try {
      const statusUrl = this.#statusUrl(tx, sender);
      sent = await sender.carrier.sendText({
        from: sender.from,
        to: whom.phone,
        body: codeText(code),
        ...(statusUrl === undefined ? {} : { statusUrl }),
      });
    } catch (error) {
      this.#deps.logger().warn('a verification code could not be texted; the caller was told to use another way', {
        orgId: tx.orgId,
        callId: ctx.callId,
        carrier: sender.carrierId,
        error,
      });
      throw cantText();
    }
    await db
      .insertInto('calls.verification_codes')
      .values({ org_id: tx.orgId, contact_id: whom.contactId, call_id: ctx.callId, sent_at: now })
      .execute();
    await this.#update(db, tx, ctx.callId, {
      attempts_left: call.attempts_left - 1,
      pending_method: 'text_code',
      pending_contact_id: whom.contactId,
      pending_since: now,
      pending_code_hash: hashCode(code),
    });
    if (sent.segments !== null) {
      await this.#deps
        .limits()
        .countTextSegments(tx, { carrierMessageId: sent.id, segments: sent.segments, paidBy: sender.paidBy });
    }
    return { status: 'code_sent', attempts_left: call.attempts_left - 1 };
  }

  /**
   * The organization's number on the call (inbound: the number called; outbound: the number calling
   * from), its carrier bound to the account that holds it, and who pays for the text. `unavailable`
   * when any of it can't be had: no such number, no such carrier, a credential removed or unreadable.
   */
  async #sender(tx: OrgTransaction, ctx: CallContext) {
    const db = callsDb(tx);
    const callRow = await db
      .selectFrom('calls.calls')
      .select(['from_number', 'to_number'])
      .where('org_id', '=', tx.orgId)
      .where('id', '=', ctx.callId)
      .executeTakeFirst();
    const from = callRow === undefined ? null : ctx.direction === 'inbound' ? callRow.to_number : callRow.from_number;
    if (from === null || from === undefined) throw cantText();
    const number = await db
      .selectFrom('core.phone_numbers')
      .select(['carrier', 'credential_id'])
      .where('org_id', '=', tx.orgId)
      .where('e164', '=', from)
      .executeTakeFirst();
    if (number === undefined) throw cantText();
    let credential: Awaited<ReturnType<ReturnType<MessageDeps['credentials']>['byId']>>;
    try {
      credential = await this.#deps.credentials().byId(number.credential_id);
    } catch {
      // An unreadable key (OwnCarrierUnavailableError `unreadable`, Q247) or the store being down.
      throw cantText();
    }
    if (credential === null) throw cantText();
    const carrier = this.#deps.adapters().adapter('carrier', number.carrier, { credential });
    if (carrier === null) throw cantText();
    return {
      carrier,
      carrierId: number.carrier,
      from: from as E164,
      paidBy: paidBy(credential),
      routeToken: credential.routeToken,
    };
  }

  /**
   * The text's status webhook (Carrier.sendText; contracts Q265): `/hooks/{carrier}/{routeToken}/sms`
   * with the route token of the credential that sends it, and the sending number as `number`, so call
   * setup counts the text's segments for this organization. Undefined without a public origin.
   */
  #statusUrl(tx: OrgTransaction, sender: { carrierId: string; from: E164; routeToken: string }): string | undefined {
    if (this.#publicOrigin === undefined) {
      if (!this.#warnedNoOrigin) {
        this.#warnedNoOrigin = true;
        this.#deps.logger().warn('VOICE_PUBLIC_ORIGIN is not set, so code texts go out without a status URL', {
          orgId: tx.orgId,
        });
      }
      return undefined;
    }
    const path = `/hooks/${encodeURIComponent(sender.carrierId)}/${encodeURIComponent(sender.routeToken)}/sms`;
    return `${this.#publicOrigin}${path}?${CARRIER_STATUS_URL_PARAMS.number}=${encodeURIComponent(sender.from)}`;
  }

  /** Whom the check is for (10.3; contracts Q21, Q136), with their number on file. */
  async #whom(tx: OrgTransaction, ctx: CallContext, appointmentId: string | undefined): Promise<Whom> {
    let contactId: ContactId;
    if (ctx.direction === 'outbound') {
      const task = await this.#deps.tasks().get(tx, ctx.taskId);
      if (task === null) throw new DomainError('not_found', "This call's task doesn't exist.");
      if (appointmentId !== undefined && !(task.subject?.kind === 'appointment' && task.subject.id === appointmentId)) {
        throw new DomainError(
          'not_found',
          'No such appointment on this call. Leave appointment_id out to verify the person the call is for.',
        );
      }
      contactId = task.contactId;
    } else if (appointmentId !== undefined) {
      // The appointments module's, through its contract (brief rule 3 (a)).
      const appointment = await this.#deps.appointments().get(tx, appointmentId);
      if (appointment === null) {
        throw new DomainError('not_found', 'No such appointment. Find it with findMyAppointment first.');
      }
      contactId = appointment.contactId;
    } else {
      const caller = ctx.phone === null ? null : await this.#deps.contacts().findByNumber(tx, ctx.phone);
      if (caller === null) {
        throw new DomainError(
          'not_found',
          "No one is on file with the caller's number. Find the appointment with findMyAppointment and pass its appointment_id.",
        );
      }
      return { contactId: caller.id, phone: caller.phone };
    }
    const contact = await this.#deps.contacts().get(tx, contactId);
    if (contact === null) throw new DomainError('not_found', 'The person this is for is no longer on file.');
    return { contactId: contact.id, phone: contact.phone };
  }

  /** The call's row, made with every attempt left on its first check, and locked for this transaction. */
  async #lockCall(db: Db, tx: OrgTransaction, callId: CallId): Promise<CallRow> {
    await db
      .insertInto('calls.verifications')
      .values({ org_id: tx.orgId, call_id: callId, attempts_left: this.#attemptsPerCall })
      .onConflict((oc) => oc.columns(['org_id', 'call_id']).doNothing())
      .execute();
    return db
      .selectFrom('calls.verifications')
      .select([
        'org_id',
        'call_id',
        'attempts_left',
        'subject_confirmed',
        'proof',
        'pending_method',
        'pending_contact_id',
        'pending_since',
        'pending_code_hash',
      ])
      .where('org_id', '=', tx.orgId)
      .where('call_id', '=', callId)
      .forUpdate()
      .executeTakeFirstOrThrow();
  }

  async #update(db: Db, tx: OrgTransaction, callId: CallId, values: Updateable<CallVerificationsTable>): Promise<void> {
    await db
      .updateTable('calls.verifications')
      .set(values)
      .where('org_id', '=', tx.orgId)
      .where('call_id', '=', callId)
      .execute();
  }

  async #verified(db: Db, tx: OrgTransaction, callId: CallId): Promise<VerifiedContact[]> {
    const rows = await db
      .selectFrom('calls.verified_contacts')
      .select(['contact_id', 'method', 'verified_at'])
      .where('org_id', '=', tx.orgId)
      .where('call_id', '=', callId)
      .orderBy('seq')
      .execute();
    return rows.map((row) => ({
      contactId: row.contact_id,
      method: row.method as VerifyCallerMethod,
      at: row.verified_at,
    }));
  }

  async #markVerified(
    db: Db,
    tx: OrgTransaction,
    callId: CallId,
    contactId: ContactId,
    method: VerifyCallerMethod,
    at: Date,
  ): Promise<void> {
    await db
      .insertInto('calls.verified_contacts')
      .values({ org_id: tx.orgId, call_id: callId, contact_id: contactId, method, verified_at: at })
      .onConflict((oc) => oc.columns(['org_id', 'call_id', 'contact_id', 'method']).doNothing())
      .execute();
  }
}

/**
 * Sets the contact's keypad PIN, as staff do (`PUT /v1/contacts/{id}/pin`; briefs QUESTIONS.md Q17),
 * which also clears its wrong entries and unlocks it (contracts Q239). Refuses a PIN that isn't 4 to 8
 * digits (CallerPinSchema) and a contact that doesn't exist with `not_found`.
 */
export async function setContactPin(
  tx: OrgTransaction,
  input: { contactId: ContactId; pin: string; setBy: string; log2N?: number },
): Promise<void> {
  if (!CallerPinSchema.safeParse(input.pin).success) {
    throw new DomainError(
      'invalid_input',
      `A PIN is ${CALLER_VERIFICATION.PIN_MIN_DIGITS} to ${CALLER_VERIFICATION.PIN_MAX_DIGITS} digits.`,
    );
  }
  await requireContact(tx, input.contactId);
  const pinHash = await hashPin(input.pin, input.log2N);
  await scoped(tx, (db) =>
    db
      .insertInto('calls.contact_pins')
      .values({ contact_id: input.contactId, org_id: tx.orgId, pin_hash: pinHash, set_by: input.setBy })
      .onConflict((oc) =>
        oc
          .columns(['org_id', 'contact_id'])
          .doUpdateSet({ pin_hash: pinHash, wrong_entries: 0, locked_at: null, set_by: input.setBy }),
      )
      .execute(),
  );
}

/** `not_found` unless the contact is this organization's. */
export async function requireContact(tx: OrgTransaction, contactId: ContactId): Promise<void> {
  const contact = await scoped(tx, (db) =>
    db
      .selectFrom('core.contacts')
      .select('id')
      .where('org_id', '=', tx.orgId)
      .where('id', '=', contactId)
      .executeTakeFirst(),
  );
  if (contact === undefined) throw new DomainError('not_found', 'There is no such contact.');
}

/** Removes the contact's PIN, so `pin` is refused for them until one is set again. */
export async function removeContactPin(tx: OrgTransaction, contactId: ContactId): Promise<boolean> {
  const result = await scoped(tx, (db) =>
    db
      .deleteFrom('calls.contact_pins')
      .where('org_id', '=', tx.orgId)
      .where('contact_id', '=', contactId)
      .executeTakeFirst(),
  );
  return Number(result.numDeletedRows) > 0;
}

function clearedPending() {
  return { pending_method: null, pending_contact_id: null, pending_since: null, pending_code_hash: null };
}

function cantText(): DomainError {
  return new DomainError(
    'unavailable',
    "A code can't be texted right now. Use pin if the keypad works, or offer to take a message.",
  );
}

function methodRefusal(ctx: CallContext, method: VerifyCallerMethod): string {
  if (ctx.direction === 'outbound')
    return 'pin and text_code are for inbound calls. On this call, use confirm_subject.';
  if (method === 'pin') return "This call can't take keypad entries. Use text_code.";
  return `confirm_subject is for outbound calls. On this call, use ${ctx.keypad ? 'pin or text_code' : 'text_code'}.`;
}

/** Whether the contact was verified on the call by a method its direction accepts (IN-5, OUT-6; Q21). */
function verifiedOn(
  verified: readonly VerifiedContact[],
  contactId: ContactId,
  direction: CallContext['direction'],
): boolean {
  return verified.some(
    (entry) => entry.contactId === contactId && VERIFY_CALLER_METHODS[direction].includes(entry.method),
  );
}

function withoutTrailingSlashes(origin: string): string {
  let end = origin.length;
  while (end > 0 && origin[end - 1] === '/') end -= 1;
  return origin.slice(0, end);
}
