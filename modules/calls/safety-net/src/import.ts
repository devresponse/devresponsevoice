// The voicemail import (design 9.1: "A job imports the recordings into Voice as `messages` once Voice is
// back"; docs/briefs/QUESTIONS.md Q26, Q27; QUESTIONS.md Q10, Q11). Every minute, for each account's
// Sync list:
// - each recording item becomes a voicemail, in steps that can each be repeated after a crash: find the
//   organization by the dialled number; insert or find the `calls.voicemails` row (source
//   `safety_net`) by its unique (carrier, carrier_call_id); store the recording at
//   `orgs/{org}/voicemails/{vm}/recording.mp3` in the active store; in one transaction as the calls
//   module that locks the row, if no message names it yet, call MessageService.recordVoicemail, name
//   the voicemail on that message (`calls.callback_requests.voicemail_id`), set `recording_key` and
//   emit `calls.voicemail.received.v1`; after that commit, delete the recording and the item at
//   Twilio. recordVoicemail stores a new message each time it is called (contracts Q266), so it is
//   called only there, once per row: a message that names the voicemail is what marks it imported.
// - new call items are counted: one error line per organization for the calls the safety net took
//   (13.4 pages a person), and a warning line for the calls call setup passed on because of the
//   organization's limits (IN-7), which aren't an outage (briefs Q27). Never a caller's number.
// - call items older than RECONCILE_AFTER_MS are checked for a recording that never got its item (a
//   failed status callback, which Twilio doesn't repeat), imported if found, then deleted.

import { E164Schema, METRICS, type MessageService, type OrgTransaction } from '@devresponse/voice-contracts';
import { countMetric, newId } from '@devresponse/voice-core';
import { type AllTables, emit, inModule, withOrg } from '@devresponse/voice-db';
import type { Transaction } from 'kysely';
import { type AccountRow, accountClient, asCalls, CARRIER, saveAccountRow, twilioCredential } from './accounts.ts';
import type { SafetyNetDeps } from './deps.ts';
import { SYNC_NAMES } from './function.ts';
import { type SafetyNetCallItem, SafetyNetListItemSchema, type SafetyNetRecordingItem } from './list.ts';
import { SAFETY_NET_SOURCE } from './tables.ts';
import type { TwilioAccount } from './twilio.ts';

/** A call item is checked for a lost recording, then deleted, once it is this old. */
export const RECONCILE_AFTER_MS = 10 * 60_000;
/** A refused call this long before the safety net took one, from the same caller, was passed on by the limits. */
export const LIMITS_WINDOW_MS = 60_000;
/** Clock skew allowed between Twilio's time and ours when matching a refused call. */
const SKEW_MS = 5_000;
/** Outcomes of a call call setup refused because of the organization's limits (briefs Q20). */
export const LIMIT_OUTCOMES = ['suspended', 'out_of_minutes', 'cap_reached'] as const;

/** The fixed messages of the operator's lines, which W1-OPS's rules watch (briefs Q27). */
export const ALERTS = {
  tookCalls: 'safety net took calls',
  tookLimitedCalls: 'safety net took calls the limits passed on',
  tookUnknownCalls: 'safety net took calls for numbers Voice does not hold',
  unknownVoicemail: 'safety-net voicemail for a number Voice does not hold, left at Twilio',
  lostItem: 'safety-net voicemail imported without its list item',
  noRecording: 'safety-net voicemail imported without its recording, which Twilio no longer has',
} as const;

/** Runs `work` in one transaction for the organization, as the calls module. */
function asOrgCalls<T>(
  deps: Pick<SafetyNetDeps, 'db'>,
  orgId: string,
  work: (trx: Transaction<AllTables>, tx: OrgTransaction) => Promise<T>,
): Promise<T> {
  return withOrg(deps.db, orgId, (tx) => inModule(tx, 'calls', (trx) => work(trx, tx)));
}

/** The payload of `calls.voicemail.received.v1` for a safety-net voicemail (calls baseline header). */
export interface VoicemailReceivedPayload {
  voicemail_id: string;
  source: typeof SAFETY_NET_SOURCE;
  /** The message (callback request) the voicemail became. */
  callback_request_id: string;
  phone_number_id: string | null;
  contact_id: string | null;
  /** The caller's number, for the inbox's identity; null when withheld. */
  from_number: string | null;
  received_at: string;
  duration_seconds: number | null;
  has_recording: boolean;
}

export function recordingKey(orgId: string, voicemailId: string): string {
  return `orgs/${orgId}/voicemails/${voicemailId}/recording.mp3`;
}

/**
 * The number row for a dialled number held by this account, or null. Only the account's own numbers
 * count: an organization with its own Twilio account controls that account's list, so an item naming a
 * number another account holds is treated as a number Voice doesn't hold (QUESTIONS.md Q13).
 */
async function numberOf(
  deps: SafetyNetDeps,
  account: AccountRow,
  e164: string | null,
): Promise<{ id: string; org_id: string } | null> {
  if (e164 === null) return null;
  const row = await asCalls(deps, (trx) =>
    trx
      .selectFrom('core.phone_numbers')
      .select(['id', 'org_id'])
      .where('e164', '=', e164)
      .where('carrier', '=', CARRIER)
      .where('credential_id', '=', account.credential_id)
      .executeTakeFirst(),
  );
  return row ?? null;
}

export interface Voicemail {
  orgId: string;
  phoneNumberId: string;
  /** The carrier's call ID: one voicemail per call. */
  carrierCallId: string;
  recordingSid: string;
  from: string | null;
  receivedAt: Date;
  durationSeconds: number | null;
}

/**
 * Imports one voicemail, once (steps 2 to 5 above). Returns the row's ID. Every step can be repeated:
 * a second run finds the row, writes the same object again if it has no message yet, and deletes at
 * Twilio what may already be gone.
 */
export async function importVoicemail(deps: SafetyNetDeps, twilio: TwilioAccount, v: Voicemail): Promise<string> {
  const from = E164Schema.safeParse(v.from).success ? v.from : null;
  const row = await asOrgCalls(deps, v.orgId, async (trx) => {
    await trx
      .insertInto('calls.voicemails')
      .values({
        id: newId('voicemail'),
        org_id: v.orgId,
        source: SAFETY_NET_SOURCE,
        phone_number_id: v.phoneNumberId,
        // The organization's contact with the caller's number, when it has one.
        contact_id: (eb) =>
          eb
            .selectFrom('core.contact_identities')
            .select('contact_id')
            .where('org_id', '=', v.orgId)
            .where('kind', '=', 'phone')
            .where('value_norm', '=', from ?? '')
            .limit(1),
        from_number: from,
        carrier: CARRIER,
        carrier_call_id: v.carrierCallId,
        duration_seconds: v.durationSeconds,
        received_at: v.receivedAt,
      })
      .onConflict((oc) =>
        oc.columns(['carrier', 'carrier_call_id']).where('carrier_call_id', 'is not', null).doNothing(),
      )
      .execute();
    const found = await trx
      .selectFrom('calls.voicemails')
      .select(['id', 'contact_id', 'from_number', 'received_at', 'duration_seconds'])
      .where('carrier', '=', CARRIER)
      .where('carrier_call_id', '=', v.carrierCallId)
      .executeTakeFirst();
    return found === undefined ? undefined : { ...found, imported: (await messageOf(trx, found.id)) !== null };
  });
  // Under row-level security a row of another organization can't be seen: never import across.
  if (row === undefined) throw new Error(`voicemail ${v.carrierCallId} is held by another organization`);

  if (!row.imported) {
    const key = recordingKey(v.orgId, row.id);
    const audio = await twilio.downloadRecording(v.recordingSid);
    if (audio !== null) {
      await deps.adapters.adapterFor('storage').put(key, audio.body, { contentType: 'audio/mpeg' });
    } else {
      deps.logger.warn(ALERTS.noRecording, { org_id: v.orgId, voicemail_id: row.id });
    }
    const messages: MessageService = deps.messages();
    await asOrgCalls(deps, v.orgId, async (trx, tx) => {
      await trx
        .selectFrom('calls.voicemails')
        .select('id')
        .where('id', '=', row.id)
        .forUpdate()
        .executeTakeFirstOrThrow();
      if ((await messageOf(trx, row.id)) !== null) return;
      const message = await messages.recordVoicemail(tx, {
        from: row.from_number,
        receivedAt: row.received_at,
        durationSeconds: row.duration_seconds,
      });
      await nameVoicemailOnMessage(trx, message.id, row.id);
      const { version } = await trx
        .updateTable('calls.voicemails')
        .set({ recording_key: audio === null ? null : key })
        .where('id', '=', row.id)
        .returning('version')
        .executeTakeFirstOrThrow();
      const payload: VoicemailReceivedPayload = {
        voicemail_id: row.id,
        source: SAFETY_NET_SOURCE,
        callback_request_id: message.id,
        phone_number_id: v.phoneNumberId,
        contact_id: row.contact_id,
        from_number: row.from_number,
        received_at: row.received_at.toISOString(),
        duration_seconds: row.duration_seconds,
        has_recording: audio !== null,
      };
      await emit(tx, {
        type: 'calls.voicemail.received.v1',
        aggregateType: 'voicemail',
        aggregateId: row.id,
        aggregateVersion: version,
        occurredAt: row.received_at,
        payload: payload as unknown as Record<string, unknown>,
      });
    });
  }
  await twilio.deleteRecording(v.recordingSid);
  return row.id;
}

/** The message (callback request) that names the voicemail, or null before it is imported. */
async function messageOf(trx: Transaction<AllTables>, voicemailId: string): Promise<string | null> {
  const found = await trx
    .selectFrom('calls.callback_requests')
    .select('id')
    .where('voicemail_id', '=', voicemailId)
    .limit(1)
    .executeTakeFirst();
  return found?.id ?? null;
}

/**
 * Names the voicemail on the message recordVoicemail stored: the calls module's callback request with
 * the message's ID. Throws when there is no such request, which rolls the message back: an import that
 * couldn't mark its voicemail would store a second message the next minute.
 */
async function nameVoicemailOnMessage(
  trx: Transaction<AllTables>,
  messageId: string,
  voicemailId: string,
): Promise<void> {
  const named = await trx
    .updateTable('calls.callback_requests')
    .set({ voicemail_id: voicemailId })
    .where('id', '=', messageId)
    .where((eb) => eb.or([eb('voicemail_id', 'is', null), eb('voicemail_id', '=', voicemailId)]))
    .executeTakeFirst();
  if (Number(named.numUpdatedRows) !== 1) {
    throw new Error(`recordVoicemail answered message ${messageId}, which is no callback request of the organization`);
  }
}

export interface AccountImport {
  imported: number;
  unknown: number;
  failed: number;
  reconciled: number;
}

type Report = (index: number, message: string, fields: Record<string, unknown>) => void;

interface Item<T> {
  index: number;
  data: T;
}

/** One account's list: recordings imported, calls counted, old calls checked and deleted. */
export async function importAccount(deps: SafetyNetDeps, account: AccountRow): Promise<AccountImport> {
  const result: AccountImport = { imported: 0, unknown: 0, failed: 0, reconciled: 0 };
  const syncSid = account.sync_service_sid;
  if (syncSid === null) return result;
  const twilio = accountClient(deps, await twilioCredential(deps, account.credential_id));
  const recordings: Array<Item<SafetyNetRecordingItem>> = [];
  const calls: Array<Item<SafetyNetCallItem>> = [];
  const items = await twilio.listItems(syncSid, SYNC_NAMES.list);
  // An item left at Twilio is reported as an error once, at the first pass that sees it, then as a
  // warning, so the operator's page doesn't repeat every minute (QUESTIONS.md Q14).
  const reportedThrough = account.reported_through === null ? -1 : Number(account.reported_through);
  const report: Report = (index, message, fields) =>
    (index > reportedThrough ? deps.logger.error : deps.logger.warn).call(deps.logger, message, fields);
  for (const item of items) {
    const parsed = SafetyNetListItemSchema.safeParse(item.data);
    if (!parsed.success) {
      deps.logger.warn('safety-net list item Voice does not write, deleted', {
        credential_id: account.credential_id,
        index: item.index,
      });
      await twilio.deleteListItem(syncSid, SYNC_NAMES.list, item.index);
    } else if (parsed.data.kind === 'recording') {
      recordings.push({ index: item.index, data: parsed.data });
    } else {
      calls.push({ index: item.index, data: parsed.data });
    }
  }

  for (const { index, data } of recordings) {
    try {
      const number = await numberOf(deps, account, data.to);
      if (number === null) {
        result.unknown++;
        report(index, ALERTS.unknownVoicemail, {
          credential_id: account.credential_id,
          recording: data.recordingSid,
        });
        continue;
      }
      await importVoicemail(deps, twilio, {
        orgId: number.org_id,
        phoneNumberId: number.id,
        carrierCallId: data.callSid ?? data.recordingSid,
        recordingSid: data.recordingSid,
        from: data.from,
        receivedAt: new Date(data.at),
        durationSeconds: data.durationSeconds,
      });
      await twilio.deleteListItem(syncSid, SYNC_NAMES.list, index);
      result.imported++;
    } catch (error) {
      result.failed++;
      report(index, 'safety-net voicemail import failed; it is tried again next minute', {
        credential_id: account.credential_id,
        recording: data.recordingSid,
        error,
      });
    }
  }

  const counted = await countCalls(deps, account, calls);
  result.reconciled = await reconcile(deps, twilio, account, counted, recordings, report);
  if (items.length > 0) {
    const last = Math.max(...items.map((item) => item.index));
    if (last > reportedThrough) await saveAccountRow(deps, account.credential_id, { reported_through: String(last) });
  }
  return result;
}

/** Logs the calls not counted yet, per organization (briefs Q27), and returns the calls counted so far. */
async function countCalls(
  deps: SafetyNetDeps,
  account: AccountRow,
  calls: Array<Item<SafetyNetCallItem>>,
): Promise<Array<Item<SafetyNetCallItem>>> {
  const through = account.calls_counted_through === null ? -1 : Number(account.calls_counted_through);
  const fresh = calls.filter((call) => call.index > through);
  if (fresh.length === 0) return calls;
  const outage = new Map<string, number>();
  const limited = new Map<string, number>();
  let unknown = 0;
  for (const { data } of fresh) {
    const number = await numberOf(deps, account, data.to);
    if (number === null) {
      unknown++;
      continue;
    }
    const passedOn = data.from !== null && (await refusedByLimits(deps, number.org_id, data.from, new Date(data.at)));
    const tally = passedOn ? limited : outage;
    tally.set(number.org_id, (tally.get(number.org_id) ?? 0) + 1);
  }
  // 13.4's inbound SLOs count the calls the safety net answered (contracts METRICS, Q269); calls for
  // numbers the account doesn't hold aren't counted. Counted once, like the lines below.
  const sum = (tally: Map<string, number>) => [...tally.values()].reduce((a, b) => a + b, 0);
  if (sum(outage) > 0) countMetric(METRICS.INBOUND_CALLS, { answered_by: 'safety_net' }, sum(outage));
  if (sum(limited) > 0) countMetric(METRICS.INBOUND_CALLS, { answered_by: 'safety_net_limits' }, sum(limited));
  for (const [orgId, count] of outage) deps.logger.error(ALERTS.tookCalls, { org_id: orgId, calls: count });
  for (const [orgId, count] of limited) deps.logger.warn(ALERTS.tookLimitedCalls, { org_id: orgId, calls: count });
  if (unknown > 0) deps.logger.error(ALERTS.tookUnknownCalls, { credential_id: account.credential_id, calls: unknown });
  await saveAccountRow(deps, account.credential_id, {
    calls_counted_through: String(Math.max(...fresh.map((call) => call.index))),
  });
  return calls;
}

/** Whether call setup refused a call from this caller, for the organization's limits, just before (IN-7). */
async function refusedByLimits(deps: SafetyNetDeps, orgId: string, from: string, at: Date): Promise<boolean> {
  const row = await asOrgCalls(deps, orgId, (trx) =>
    trx
      .selectFrom('calls.calls')
      .select('id')
      .where('direction', '=', 'inbound')
      .where('from_number', '=', from)
      .where('outcome', 'in', [...LIMIT_OUTCOMES])
      .where('started_at', '>=', new Date(at.getTime() - LIMITS_WINDOW_MS))
      .where('started_at', '<=', new Date(at.getTime() + SKEW_MS))
      .limit(1)
      .executeTakeFirst(),
  );
  return row !== undefined;
}

/**
 * Call items old enough that their recording's item would have come: a call whose recording has no
 * item and no voicemail row is looked up at Twilio and imported (QUESTIONS.md Q11); then the call item
 * is deleted. A call for a number Voice doesn't hold keeps its item if it left a recording.
 */
async function reconcile(
  deps: SafetyNetDeps,
  twilio: TwilioAccount,
  account: AccountRow,
  calls: Array<Item<SafetyNetCallItem>>,
  recordings: Array<Item<SafetyNetRecordingItem>>,
  report: Report,
): Promise<number> {
  const syncSid = account.sync_service_sid as string;
  const now = deps.now().getTime();
  const pending = new Set(recordings.map((r) => r.data.callSid));
  let reconciled = 0;
  for (const { index, data } of calls) {
    if (now - Date.parse(data.at) < RECONCILE_AFTER_MS) continue;
    try {
      const callSid = data.callSid;
      if (callSid !== null && data.outcome !== 'message' && !pending.has(callSid) && !(await imported(deps, callSid))) {
        const found = await twilio.recordingsOfCall(callSid);
        if (found.length > 0) {
          const number = await numberOf(deps, account, data.to);
          if (number === null) {
            report(index, ALERTS.unknownVoicemail, { credential_id: account.credential_id, call: callSid });
            continue;
          }
          for (const recording of found) {
            await importVoicemail(deps, twilio, {
              orgId: number.org_id,
              phoneNumberId: number.id,
              carrierCallId: found.length === 1 ? callSid : `${callSid}:${recording.sid}`,
              recordingSid: recording.sid,
              from: data.from,
              receivedAt: recording.startedAt ?? new Date(data.at),
              durationSeconds: recording.durationSeconds,
            });
            reconciled++;
            deps.logger.warn(ALERTS.lostItem, { org_id: number.org_id, credential_id: account.credential_id });
          }
        }
      }
      await twilio.deleteListItem(syncSid, SYNC_NAMES.list, index);
    } catch (error) {
      report(index, 'safety-net call check failed; it is tried again next minute', {
        credential_id: account.credential_id,
        error,
      });
    }
  }
  return reconciled;
}

async function imported(deps: SafetyNetDeps, callSid: string): Promise<boolean> {
  const row = await asCalls(deps, (trx) =>
    trx
      .selectFrom('calls.voicemails')
      .select('id')
      .where('carrier', '=', CARRIER)
      .where('carrier_call_id', '=', callSid)
      .executeTakeFirst(),
  );
  return row !== undefined;
}

export interface ImportPass {
  accounts: number;
  imported: number;
  failedAccounts: string[];
}

/** One pass over every account with a safety net. One account's failure leaves the others to run. */
export async function importPass(deps: SafetyNetDeps): Promise<ImportPass> {
  const accounts = await asCalls(deps, (trx) =>
    trx
      .selectFrom('calls.safety_net_accounts')
      .selectAll()
      .where('sync_service_sid', 'is not', null)
      .orderBy('credential_id')
      .execute(),
  );
  const pass: ImportPass = { accounts: accounts.length, imported: 0, failedAccounts: [] };
  for (const account of accounts) {
    try {
      pass.imported += (await importAccount(deps, account)).imported;
    } catch (error) {
      pass.failedAccounts.push(account.credential_id);
      deps.logger.error('safety-net import failed for an account', { credential_id: account.credential_id, error });
    }
  }
  return pass;
}
