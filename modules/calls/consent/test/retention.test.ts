// The nightly purge of consent records no longer in use (12 "Retention"; briefs QUESTIONS.md Q42,
// decided 9 December 2026; QUESTIONS.md Q4): what goes after 3 calendar years out of use, what stays,
// that no answer of the service changes, and one organization never reaching another's records.

import type {
  ConsentChannel,
  ConsentPurpose,
  ConsentStatus,
  OrgId,
  OutboundPurpose,
} from '@devresponse/voice-contracts';
import { OutboundPurposeSchema } from '@devresponse/voice-contracts';
import { createLogger } from '@devresponse/voice-core';
import { withOrg } from '@devresponse/voice-db';
import { sendNothing, useTestDatabase } from '@devresponse/voice-db/testing';
import { beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import { consentRecordsPurgeJob } from '../src/jobs.ts';
import { CONSENT_PURGE_BATCH, purgeConsentRecords } from '../src/retention.ts';
import { servicesFor } from './api-harness.ts';
import { clearConsent, ensureOrg, type Harness, harness } from './helpers.ts';

const database = useTestDatabase();
const ORG_A = 'org_cons_ret_a';
const ORG_B = 'org_cons_ret_b';
const JANE = '+15145550141';
const JOHN = '+15145550142';
const PAT = '+15145550143';
const NOW = new Date('2030-06-01T12:00:00Z');
/** NOW less 3 calendar years: a record ended at or before this goes. */
const CUTOFF = new Date('2027-06-01T12:00:00Z');
const DAY_MS = 86_400_000;
const OLD = new Date('2026-12-10T15:00:00Z');
const silent = createLogger({ write: () => {} });

let h: Harness;

function day(n: number, from: Date = OLD): Date {
  return new Date(from.getTime() + n * DAY_MS);
}

async function add(
  orgId: OrgId,
  phone: string,
  channel: ConsentChannel,
  purpose: ConsentPurpose,
  status: ConsentStatus,
  at: Date,
): Promise<string> {
  const record = await withOrg(database.db, orgId, (tx) =>
    h.consent.record(tx, {
      phone,
      channel,
      purpose,
      status,
      source: { kind: 'api', ref: 'form-ret' },
      wording: `Form: ${channel} ${purpose} ${status}`,
      at,
    }),
  );
  return record.id;
}

async function ids(orgId: OrgId, phone: string): Promise<string[]> {
  const records = await withOrg(database.db, orgId, (tx) => h.consent.history(tx, phone));
  return records.map((record) => record.id);
}

/** Every answer the service gives for the number, so a test can show the purge changes none. */
async function answers(orgId: OrgId, phone: string) {
  return withOrg(database.db, orgId, async (tx) => {
    const out: Record<string, unknown> = { optedOut: await h.consent.optedOut(tx, phone) };
    for (const purpose of OutboundPurposeSchema.options as OutboundPurpose[]) {
      out[`task:${purpose}`] = await h.consent.taskConsent(tx, phone, purpose);
      out[`writing:${purpose}`] = await h.consent.taskConsentInWriting(tx, phone, purpose);
      for (const channel of ['voice', 'sms'] as const) {
        out[`${channel}:${purpose}`] = await h.consent.status(tx, { phone, channel, purpose });
      }
    }
    return out;
  });
}

function purge() {
  return purgeConsentRecords(database.db, { now: NOW, logger: silent });
}

beforeEach(async () => {
  await database.ready();
  await clearConsent(database);
  await ensureOrg(database, ORG_A);
  await ensureOrg(database, ORG_B);
  h = harness();
  h.clock.set(NOW);
});

describe('purgeConsentRecords', () => {
  it('deletes a record replaced or withdrawn more than 3 years ago; the record that ended it stays while in use', async () => {
    const grant = await add(ORG_A, JANE, 'voice', 'survey', 'granted', OLD);
    const withdrawal = await add(ORG_A, JANE, 'voice', 'survey', 'withdrawn', day(1));
    const replaced = await add(ORG_A, JANE, 'voice', 'reminder', 'granted', day(2));
    const newer = await add(ORG_A, JANE, 'voice', 'reminder', 'granted', day(-1, CUTOFF));
    const before = await answers(ORG_A, JANE);
    expect(await purge()).toEqual({ deleted: 2 });
    expect(await ids(ORG_A, JANE)).toEqual([withdrawal, newer]);
    expect(grant).not.toBe(replaced);
    expect(await answers(ORG_A, JANE)).toEqual(before);
  });

  it('keeps a record ended 3 years less a day ago, and deletes it once the 3 years are up', async () => {
    const replaced = await add(ORG_A, JANE, 'voice', 'follow_up', 'granted', OLD);
    const newer = await add(ORG_A, JANE, 'voice', 'follow_up', 'granted', day(1, CUTOFF));
    expect(await purge()).toEqual({ deleted: 0 });
    expect(await ids(ORG_A, JANE)).toEqual([replaced, newer]);
    expect(await purgeConsentRecords(database.db, { now: day(1, NOW), logger: silent })).toEqual({ deleted: 1 });
    expect(await ids(ORG_A, JANE)).toEqual([newer]);
  });

  it('keeps the record in use whatever its age', async () => {
    const ancient = await add(ORG_A, JANE, 'voice', 'survey', 'granted', new Date('2020-01-01T00:00:00Z'));
    const sms = await add(ORG_A, JANE, 'sms', 'survey', 'withdrawn', OLD);
    expect(await purge()).toEqual({ deleted: 0 });
    expect(await ids(ORG_A, JANE)).toEqual([ancient, sms]);
  });

  it('a withdrawal follows the same rule: replaced long ago it goes, and "stop calling me" goes once a newer one covers every purpose', async () => {
    const withdrawn = await add(ORG_A, JANE, 'voice', 'selling', 'withdrawn', OLD);
    const regranted = await add(ORG_A, JANE, 'voice', 'selling', 'granted', day(1));
    const stop = await add(ORG_A, JOHN, 'voice', 'any', 'withdrawn', OLD);
    const stopAgain = await add(ORG_A, JOHN, 'voice', 'any', 'withdrawn', day(1));
    const before = [await answers(ORG_A, JANE), await answers(ORG_A, JOHN)];
    expect(await purge()).toEqual({ deleted: 2 });
    expect(await ids(ORG_A, JANE)).toEqual([regranted]);
    expect(await ids(ORG_A, JOHN)).toEqual([stopAgain]);
    expect([withdrawn, stop]).not.toContain(regranted);
    expect([await answers(ORG_A, JANE), await answers(ORG_A, JOHN)]).toEqual(before);
  });

  it('keeps what optedOut reads: "stop calling me" stays while it is the newest, even when each purpose was later withdrawn one by one (Q4)', async () => {
    const stop = await add(ORG_A, PAT, 'voice', 'any', 'withdrawn', OLD);
    for (const purpose of OutboundPurposeSchema.options) await add(ORG_A, PAT, 'voice', purpose, 'withdrawn', day(1));
    const before = await answers(ORG_A, PAT);
    expect(before.optedOut).toBe(true);
    await purge();
    expect(await ids(ORG_A, PAT)).toContain(stop);
    expect(await answers(ORG_A, PAT)).toEqual(before);
  });

  it('keeps the newest grant on a channel, which ends an older opt-out, until a newer grant exists (Q4)', async () => {
    await add(ORG_A, PAT, 'voice', 'any', 'withdrawn', OLD);
    const grant = await add(ORG_A, PAT, 'voice', 'survey', 'granted', day(1));
    await add(ORG_A, PAT, 'voice', 'survey', 'withdrawn', day(2));
    const before = await answers(ORG_A, PAT);
    expect(before.optedOut).toBe(false);
    await purge();
    expect(await ids(ORG_A, PAT)).toContain(grant);
    expect(await answers(ORG_A, PAT)).toEqual(before);
  });

  it("never deletes another organization's records, and a record is only ended by its own organization's", async () => {
    const theirs = await add(ORG_B, JANE, 'voice', 'survey', 'granted', OLD);
    await add(ORG_A, JANE, 'voice', 'survey', 'withdrawn', day(1));
    const replacedB = await add(ORG_B, JOHN, 'voice', 'reminder', 'granted', OLD);
    const newerB = await add(ORG_B, JOHN, 'voice', 'reminder', 'granted', day(1));
    const mineA = await add(ORG_A, JOHN, 'voice', 'reminder', 'granted', OLD);
    expect(await purge()).toEqual({ deleted: 1 });
    expect(await ids(ORG_B, JANE)).toEqual([theirs]);
    expect(await ids(ORG_B, JOHN)).toEqual([newerB]);
    expect(await ids(ORG_A, JOHN)).toEqual([mineA]);
    expect(replacedB).not.toBe(newerB);
  });

  it('a second run deletes nothing more', async () => {
    await add(ORG_A, JANE, 'voice', 'survey', 'granted', OLD);
    await add(ORG_A, JANE, 'voice', 'survey', 'granted', day(1));
    await add(ORG_A, JANE, 'voice', 'survey', 'withdrawn', day(2));
    await add(ORG_A, JOHN, 'sms', 'reminder', 'granted', OLD);
    await add(ORG_A, JOHN, 'sms', 'any', 'withdrawn', day(1));
    const first = await purge();
    expect(first.deleted).toBeGreaterThan(0);
    expect(await purge()).toEqual({ deleted: 0 });
  });

  it('goes through more records than one batch, and leaves the do-not-call list alone', async () => {
    const count = CONSENT_PURGE_BATCH + 3;
    for (let i = 0; i < count; i += 1) {
      await add(ORG_A, JANE, 'voice', 'survey', 'granted', new Date(OLD.getTime() + i * 1_000));
    }
    await withOrg(database.db, ORG_A, (tx) =>
      h.consent.addDoNotCall(tx, { phone: JANE, source: { kind: 'api', ref: 'usr_ret' } }),
    );
    expect(await purge()).toEqual({ deleted: count - 1 });
    expect(await ids(ORG_A, JANE)).toHaveLength(1);
    expect(await withOrg(database.db, ORG_A, (tx) => h.consent.doNotCall(tx, JANE))).not.toBeNull();
  });
});

describe('consent.records_purge', () => {
  it('runs nightly at a minute of its own, as the platform, at the clock of the server', async () => {
    expect(consentRecordsPurgeJob.schedules).toEqual([{ cron: '57 3 * * *', tz: 'UTC', data: {} }]);
    await add(ORG_A, JANE, 'voice', 'survey', 'granted', OLD);
    const newer = await add(ORG_A, JANE, 'voice', 'survey', 'granted', day(1));
    await consentRecordsPurgeJob.run({
      id: 'job_ret',
      name: consentRecordsPurgeJob.name,
      data: {},
      orgId: null,
      attempt: 1,
      signal: new AbortController().signal,
      logger: silent,
      db: database.db,
      send: sendNothing(),
      services: servicesFor(database, h),
    });
    expect(await ids(ORG_A, JANE)).toEqual([newer]);
  });
});
