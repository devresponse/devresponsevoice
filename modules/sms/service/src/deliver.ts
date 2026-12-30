// Sending a text that is already an sms.messages row (contracts domains/sms.ts). Two paths:
//
// - At once (`sendNow`), for a verification code, inside the caller's transaction: the caller needs to
//   know whether the code went, and the code itself is never stored, so it can't wait for a job. The
//   row goes `sent` or `failed` in that transaction (and is gone with it if the caller rolls back).
// - By the `sms.send` job (`deliverQueued`) for everything else. The row goes `sending` in its own
//   transaction before the carrier is asked, so a run that dies after the carrier took the text never
//   sends it twice: the next run finds it `sending` and marks it `failed` (`unknown_outcome`). While the
//   carrier or account that holds the number can't be used, or fails in a way worth trying again, the
//   text goes back to `queued` and the job tries again later; after the last try it fails. It never
//   moves to another carrier or account (review items 64, 65).
//
// The credits a text costs are held in the claim, charged with the outcome and given back when it didn't
// go (credits.ts); the carrier's status webhook corrects them later (inbound.ts).

import { jobServices } from '@devresponse/voice-api-kit';
import { type OrgTransaction, VendorError } from '@devresponse/voice-contracts';
import { withOrg } from '@devresponse/voice-db';
import { defineJob } from '@devresponse/voice-jobs';
import { z } from 'zod';
import { countSent, estimateSegments, isClaimCode, textUse } from './credits.ts';
import { depsFromServices, type SmsDeps } from './deps.ts';
import { emitMessage, SMS_EVENTS } from './events.ts';
import { type SmsTrx, scoped } from './scope.ts';
import { type BoundCarrier, carrierFor, type NumberRow, numberById, statusUrl } from './sender.ts';

/** Why a queued text failed for good, as sms.messages.error_code stores it. */
export type FailureCode =
  | 'no_sender'
  | 'carrier_unavailable'
  | 'allowance'
  | 'opted_out'
  | 'carrier_error'
  | 'unknown_outcome';

/** The text and what sending it needs, as the row and its thread hold them. */
interface Outgoing {
  id: string;
  org_id: string;
  thread_id: string;
  body: string;
  status: string;
  phone_number_id: string;
  other_e164: string;
  source_module: string | null;
}

async function loadOutgoing(trx: SmsTrx, id: string, lock: boolean): Promise<Outgoing | undefined> {
  let query = trx
    .selectFrom('sms.messages as m')
    .innerJoin('sms.threads as t', (join) => join.onRef('t.org_id', '=', 'm.org_id').onRef('t.id', '=', 'm.thread_id'))
    .select([
      'm.id',
      'm.org_id',
      'm.thread_id',
      'm.body',
      'm.status',
      'm.source_module',
      't.phone_number_id',
      't.other_e164',
    ])
    .where('m.id', '=', id)
    .where('m.direction', '=', 'outbound');
  if (lock) query = query.forUpdate('m');
  return query.executeTakeFirst();
}

/** Whether the other number replied STOP to this business number (sms.opt_outs). */
export async function optedOut(trx: SmsTrx, orgId: string, phoneNumberId: string, other: string): Promise<boolean> {
  const row = await trx
    .selectFrom('sms.opt_outs')
    .select('keyword')
    .where('org_id', '=', orgId)
    .where('phone_number_id', '=', phoneNumberId)
    .where('other_e164', '=', other)
    .executeTakeFirst();
  return row !== undefined;
}

/** Sets a text's status (and what goes with it) and emits `sms.message.updated.v1`. */
export async function setStatus(
  tx: OrgTransaction,
  trx: SmsTrx,
  id: string,
  set: {
    status: 'queued' | 'sending' | 'sent' | 'failed';
    at: Date;
    errorCode?: string | null;
    carrierMessageId?: string;
    segments?: number | null;
    bound?: BoundCarrier;
  },
): Promise<void> {
  await trx
    .updateTable('sms.messages')
    .set({
      status: set.status,
      status_at: set.at,
      ...(set.errorCode === undefined ? {} : { error_code: set.errorCode }),
      ...(set.carrierMessageId === undefined ? {} : { carrier_message_id: set.carrierMessageId }),
      ...(set.segments === undefined || set.segments === null ? {} : { segments: set.segments }),
      ...(set.bound === undefined
        ? {}
        : { carrier: set.bound.carrierId, credential_id: set.bound.credential.id, paid_by: set.bound.paidBy }),
    })
    .where('id', '=', id)
    .execute();
  await emitMessage(tx, trx, SMS_EVENTS.messageUpdated, id);
}

/** Whether a carrier's failure is worth trying again: it is down, slow, or refusing for now. */
function retryable(error: unknown): boolean {
  return !(error instanceof VendorError && (error.kind === 'invalid_request' || error.kind === 'not_found'));
}

/** What the carrier answered: the text's ID and segments (estimated until it counts them), or why it didn't go. */
type CarrierAnswer =
  | { sent: true; id: string; segments: number }
  | { sent: false; code: FailureCode; retry: boolean; error?: unknown };

/**
 * The checks before a send, then the send: the carrier and account that hold the number, the credits
 * for the text (never asked for a claim code), and the carrier itself. Inside the organization's transaction (any
 * module, or none): the limits enter the billing module on their own.
 */
async function ask(
  tx: OrgTransaction,
  deps: SmsDeps,
  number: NumberRow,
  text: { to: string; body: string; sourceModule: string | null },
): Promise<{ answer: CarrierAnswer; bound: BoundCarrier | null }> {
  const bound = await carrierFor(deps, number);
  if (bound === null) return { answer: { sent: false, code: 'carrier_unavailable', retry: true }, bound };
  const estimate = estimateSegments(text.body);
  if (!isClaimCode(text.sourceModule)) {
    const check = await deps.limits().checkUse(tx, { kind: 'text_sent', quantity: estimate, paidBy: bound.paidBy });
    if (!check.allowed) return { answer: { sent: false, code: 'allowance', retry: false }, bound };
  }
  const url = statusUrl(deps, bound, number.e164, tx.orgId);
  try {
    const sent = await bound.carrier.sendText({
      from: number.e164 as never,
      to: text.to as never,
      body: text.body,
      ...(url === undefined ? {} : { statusUrl: url }),
    });
    return { answer: { sent: true, id: sent.id, segments: sent.segments ?? estimate }, bound };
  } catch (error) {
    return { answer: { sent: false, code: 'carrier_error', retry: retryable(error), error }, bound };
  }
}

/**
 * Sends a queued text now, inside the caller's transaction, with `body` as given (a verification code
 * text, whose stored body is masked). Resolves to how it went; the row and its events say the same.
 */
export async function sendNow(
  tx: OrgTransaction,
  deps: SmsDeps,
  input: { messageId: string; number: NumberRow; to: string; body: string; sourceModule: string | null },
): Promise<{ sent: true; carrierMessageId: string; segments: number } | { sent: false; code: FailureCode }> {
  const { answer, bound } = await ask(tx, deps, input.number, input);
  const at = deps.now();
  if (!answer.sent) {
    deps.logger().warn('sms.send_failed', {
      orgId: tx.orgId,
      message_id: input.messageId,
      reason: answer.code,
      carrier: input.number.carrier,
      ...(answer.error === undefined ? {} : { error: errorText(answer.error) }),
    });
    await scoped(tx, (trx) =>
      setStatus(tx, trx, input.messageId, {
        status: 'failed',
        at,
        errorCode: answer.code,
        ...(bound === null ? {} : { bound }),
      }),
    );
    return { sent: false, code: answer.code };
  }
  const ready = bound as BoundCarrier;
  await scoped(tx, (trx) =>
    setStatus(tx, trx, input.messageId, {
      status: 'sent',
      at,
      errorCode: null,
      carrierMessageId: answer.id,
      segments: answer.segments,
      bound: ready,
    }),
  );
  await countSent(tx, deps, {
    messageId: input.messageId,
    sourceModule: input.sourceModule,
    segments: answer.segments,
    paidBy: ready.paidBy,
    carrier: ready.carrierId,
  });
  return { sent: true, carrierMessageId: answer.id, segments: answer.segments };
}

/** The `sms.send` job's data: IDs only. */
export const SendJobData = z.strictObject({ orgId: z.string().min(1), messageId: z.string().min(1) });

/** How many times `sms.send` runs again after a failed try, so a text waits about 4 hours at most. */
export const SEND_RETRY = { limit: 8, delaySeconds: 30, backoff: true, maxDelaySeconds: 3_600 } as const;

/**
 * One run of `sms.send` for a queued text. `lastAttempt` says whether a failure worth trying again
 * should still fail the text for good. Throws to have the job try again.
 */
export async function deliverQueued(
  deps: SmsDeps,
  input: { orgId: string; messageId: string; lastAttempt: boolean },
): Promise<'sent' | 'failed' | 'skipped'> {
  const { orgId, messageId, lastAttempt } = input;
  // 1. Claim it: `queued` → `sending`, in its own transaction, after the checks.
  type Claim =
    | { kind: 'skip' }
    | { kind: 'failed' }
    | { kind: 'retry'; code: FailureCode }
    | { kind: 'send'; row: Outgoing; number: NumberRow; bound: BoundCarrier };
  const claim: Claim = await withOrg(deps.db, orgId, async (tx) => {
    const found = await scoped(tx, async (trx) => {
      const row = await loadOutgoing(trx, messageId, true);
      if (row === undefined) return { row: undefined, number: null, stop: false as const };
      const at = deps.now();
      if (row.status === 'sending') {
        // An earlier run died after it claimed the text: it may have gone, so it is never sent again.
        await setStatus(tx, trx, row.id, { status: 'failed', at, errorCode: 'unknown_outcome' });
        return { row: undefined, number: null, stop: true as const };
      }
      if (row.status !== 'queued') return { row: undefined, number: null, stop: false as const };
      if (await optedOut(trx, orgId, row.phone_number_id, row.other_e164)) {
        await setStatus(tx, trx, row.id, { status: 'failed', at, errorCode: 'opted_out' });
        return { row: undefined, number: null, stop: true as const };
      }
      const number = await numberById(trx, orgId, row.phone_number_id);
      if (number === null) {
        await setStatus(tx, trx, row.id, { status: 'failed', at, errorCode: 'no_sender' });
        return { row: undefined, number: null, stop: true as const };
      }
      return { row, number, stop: false as const };
    });
    if (found.stop) return { kind: 'failed' };
    if (found.row === undefined || found.number === null) return { kind: 'skip' };
    const { row, number } = found;
    const bound = await carrierFor(deps, number);
    if (bound === null) {
      if (!lastAttempt) return { kind: 'retry', code: 'carrier_unavailable' };
      await scoped(tx, (trx) =>
        setStatus(tx, trx, row.id, { status: 'failed', at: deps.now(), errorCode: 'carrier_unavailable' }),
      );
      return { kind: 'failed' };
    }
    // A claim code goes at once, never through this job, so every text here is held for.
    const use = textUse('text_sent', row.id, estimateSegments(row.body), bound.paidBy);
    const check = await deps.limits().holdUse(tx, use);
    if (!check.allowed) {
      await scoped(tx, (trx) =>
        setStatus(tx, trx, row.id, { status: 'failed', at: deps.now(), errorCode: 'allowance', bound }),
      );
      return { kind: 'failed' };
    }
    await scoped(tx, (trx) => setStatus(tx, trx, row.id, { status: 'sending', at: deps.now(), bound }));
    return { kind: 'send', row, number, bound };
  });
  if (claim.kind === 'skip') return 'skipped';
  if (claim.kind === 'failed') return 'failed';
  if (claim.kind === 'retry') {
    deps.logger().warn('sms.send_waits', { orgId, message_id: messageId, reason: claim.code });
    throw new Error(`the text ${messageId} waits: ${claim.code}`);
  }

  // 2. The carrier, outside any transaction.
  const { row, number, bound } = claim;
  const url = statusUrl(deps, bound, number.e164, orgId);
  let answer: CarrierAnswer;
  try {
    const sent = await bound.carrier.sendText({
      from: number.e164 as never,
      to: row.other_e164 as never,
      body: row.body,
      ...(url === undefined ? {} : { statusUrl: url }),
    });
    answer = { sent: true, id: sent.id, segments: sent.segments ?? estimateSegments(row.body) };
  } catch (error) {
    answer = { sent: false, code: 'carrier_error', retry: retryable(error), error };
  }

  // 3. The outcome. A failure worth trying again puts the text back to `queued` and commits that
  // before the job is failed, so the next run sends it.
  const outcome = await withOrg(deps.db, orgId, async (tx) => {
    const at = deps.now();
    if (answer.sent) {
      await scoped(tx, (trx) =>
        setStatus(tx, trx, row.id, {
          status: 'sent',
          at,
          errorCode: null,
          carrierMessageId: answer.id,
          segments: answer.segments,
          bound,
        }),
      );
      await countSent(tx, deps, {
        messageId: row.id,
        sourceModule: row.source_module,
        segments: answer.segments,
        paidBy: bound.paidBy,
        carrier: bound.carrierId,
      });
      return 'sent' as const;
    }
    deps.logger().warn('sms.send_failed', {
      orgId,
      message_id: row.id,
      reason: answer.code,
      carrier: bound.carrierId,
      ...(answer.error === undefined ? {} : { error: errorText(answer.error) }),
    });
    await deps.limits().releaseUse(tx, { kind: 'text_sent', source: { module: 'sms', id: row.id } });
    if (answer.retry && !lastAttempt) {
      await scoped(tx, (trx) => setStatus(tx, trx, row.id, { status: 'queued', at }));
      return 'retry' as const;
    }
    await scoped(tx, (trx) => setStatus(tx, trx, row.id, { status: 'failed', at, errorCode: answer.code }));
    return 'failed' as const;
  });
  if (outcome === 'retry') throw new Error(`the carrier failed to send ${row.id}; trying again later`);
  return outcome;
}

/** What a log line says of a carrier's failure: its kind, never its message, which may name a number. */
function errorText(error: unknown): string {
  if (error instanceof VendorError) return `VendorError ${error.kind}`;
  return error instanceof Error ? error.name : typeof error;
}

export const sendJob = defineJob({
  name: 'sms.send',
  data: SendJobData,
  retry: SEND_RETRY,
  timeoutSeconds: 120,
  async run(job) {
    const deps = depsFromServices(jobServices(job));
    await deliverQueued(deps, {
      orgId: job.data.orgId,
      messageId: job.data.messageId,
      lastAttempt: job.attempt > SEND_RETRY.limit,
    });
  },
});
