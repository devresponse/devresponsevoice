// The organization's QR codes and its public business page (design 22.1, 22.3).

import { randomInt } from 'node:crypto';
import { etagOf } from '@devresponse/voice-api-kit';
import {
  DomainError,
  type OrgId,
  type OrgTransaction,
  QR_LIMITS,
  QR_SLUG_ALPHABET,
  QR_SLUG_LENGTH,
  type QrSign,
  type QrTarget,
  qrTargetUrl,
} from '@devresponse/voice-contracts';
import { newId } from '@devresponse/voice-core';
import { type Selectable, sql } from 'kysely';
import { scoped } from './scope.ts';
import type { QrCodesTable } from './tables.ts';

export interface CodeInput {
  name: string;
  target: QrTarget;
  target_url: string | null;
  enabled: boolean;
  sign: QrSign;
}

/** Every field may be left out, or be undefined. */
export type CodeChange = { [K in Exclude<keyof CodeInput, 'sign'>]?: CodeInput[K] | undefined } & {
  sign?: { [K in keyof QrSign]?: QrSign[K] | undefined } | undefined;
};

/** A code with the organization's public business page and its scans. */
export interface CodeView extends Selectable<QrCodesTable> {
  profile_url: string | null;
  scans_total: string;
  scans_recent: string;
  last_scan_at: Date | null;
}

const notFound = () => new DomainError('not_found', 'No QR code with that ID in this organization.');

/** Who changes something, and what Voice's own addresses are. */
export interface ChangeContext {
  actor: string;
  origin: string;
  /** Host names that serve /q/, or did. */
  ownHosts: ReadonlySet<string>;
  now: Date;
}

export function newSlug(): string {
  let slug = '';
  for (let i = 0; i < QR_SLUG_LENGTH; i++) slug += QR_SLUG_ALPHABET.charAt(randomInt(QR_SLUG_ALPHABET.length));
  return slug;
}

/** Where a code leads: its own address or the organization's page. Null when it has none. */
export function destination(row: Pick<CodeView, 'target' | 'target_url' | 'profile_url'>): string | null {
  return row.target === 'url' ? row.target_url : row.profile_url;
}

/** What the paper holds: the origin the code was made with. `origin` is today's, for one older than the column. */
export function scanUrl(row: Pick<CodeView, 'origin' | 'slug'>, origin: string): string {
  return `${row.origin ?? origin}/q/${row.slug}`;
}

export function codeJson(row: CodeView, origin: string) {
  return {
    id: row.id,
    name: row.name,
    scan_url: scanUrl(row, origin),
    target: row.target,
    target_url: row.target_url,
    opens_url: row.enabled && row.blocked_at === null ? destination(row) : null,
    enabled: row.enabled,
    blocked: row.blocked_at !== null,
    sign: {
      template: row.template,
      size: row.size,
      mark: row.mark,
      message: row.message,
      language: row.language,
    },
    scans: {
      total: Number(row.scans_total),
      last_30_days: Number(row.scans_recent),
      last_at: row.last_scan_at?.toISOString() ?? null,
    },
    created_at: row.created_at.toISOString(),
    updated_at: row.updated_at.toISOString(),
  };
}

/** The code's ETag: somebody who scans it between a read and a change doesn't refuse the change. */
export function codeEtag(json: ReturnType<typeof codeJson>): string {
  const { name, target, target_url, enabled, sign, updated_at } = json;
  return etagOf(json, { name, target, target_url, enabled, sign, updated_at });
}

/** An address's host name as it is looked up: a dot at the end says nothing new. */
export const hostOf = (url: URL): string => url.hostname.replace(/\.$/, '');

/** Whether the path is a code's, however it is written: `/%71/`, `//q/`. */
function isCodePath(path: string): boolean {
  let plain = path;
  try {
    plain = decodeURIComponent(path);
  } catch {
    // Not UTF-8: no server reads it as /q/.
  }
  return /^\/+q\//i.test(plain);
}

/**
 * The address to keep for one a person typed. A code that opens another code's address could go round in
 * circles, so Voice's own are refused, on every host that serves them.
 */
function checkedUrl(field: string, text: string, { ownHosts }: Pick<ChangeContext, 'ownHosts'>): string {
  const url = qrTargetUrl(text);
  if (url === null) throw new DomainError('invalid_input', `${field} is not a web address.`);
  const parsed = new URL(url);
  if (ownHosts.has(hostOf(parsed)) && isCodePath(parsed.pathname)) {
    throw new DomainError('invalid_input', `${field} is the address of a QR code. Give the page it opens instead.`);
  }
  return url;
}

function requireUrl(target: QrTarget, url: string | null): void {
  if (target === 'url' && url === null) {
    throw new DomainError('invalid_input', 'target_url is needed while target is url.');
  }
}

/** Codes with their scans, the newest first. */
export async function listCodes(
  tx: OrgTransaction,
  options: { now: Date; limit: number; before?: string; id?: string },
): Promise<{ items: CodeView[]; next: string | null }> {
  const rows = await scoped(tx, (trx) => {
    let query = trx
      .selectFrom('qr.codes as c')
      .innerJoin('core.orgs as o', 'o.id', 'c.org_id')
      .leftJoin('qr.org_settings as s', 's.org_id', 'c.org_id')
      .leftJoinLateral(
        (eb) =>
          eb
            .selectFrom('qr.scan_days as d')
            .whereRef('d.org_id', '=', 'c.org_id')
            .whereRef('d.code_id', '=', 'c.id')
            .select([
              sql<string | null>`sum(d.scans)`.as('total'),
              sql<
                string | null
              >`sum(d.scans) FILTER (WHERE d.day > (${options.now}::timestamptz AT TIME ZONE o.timezone)::date - ${QR_LIMITS.RECENT_DAYS}::int)`.as(
                'recent',
              ),
              sql<Date | null>`max(d.last_at)`.as('last_at'),
            ])
            .as('d'),
        (join) => join.onTrue(),
      )
      .selectAll('c')
      .select([
        's.profile_url',
        sql<string>`coalesce(d.total, 0)`.as('scans_total'),
        sql<string>`coalesce(d.recent, 0)`.as('scans_recent'),
        'd.last_at as last_scan_at',
      ])
      .where('c.deleted_at', 'is', null)
      .orderBy('c.id', 'desc')
      .limit(options.limit + 1);
    if (options.before !== undefined) query = query.where('c.id', '<', options.before);
    if (options.id !== undefined) query = query.where('c.id', '=', options.id);
    return query.execute();
  });
  const items = rows.slice(0, options.limit);
  return { items, next: rows.length > options.limit ? (items.at(-1)?.id ?? null) : null };
}

/** The code; locked for a change when `lock` is set. */
export async function getCode(tx: OrgTransaction, id: string, now: Date, lock = false): Promise<CodeView> {
  if (lock) {
    await scoped(tx, (trx) => trx.selectFrom('qr.codes').select('id').where('id', '=', id).forUpdate().execute());
  }
  const { items } = await listCodes(tx, { now, limit: 1, id });
  if (items[0] === undefined) throw notFound();
  return items[0];
}

export async function createCode(
  tx: OrgTransaction,
  orgId: OrgId,
  input: CodeInput,
  context: ChangeContext,
): Promise<CodeView> {
  requireUrl(input.target, input.target_url);
  const id = newId('qrCode');
  await scoped(tx, async (trx) => {
    // One at a time in an organization, so two at once can't both take the last place.
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`qr.codes:${orgId}`}, 0))`.execute(trx);
    const { count } = await trx
      .selectFrom('qr.codes')
      .select((eb) => eb.fn.countAll<string>().as('count'))
      .where('deleted_at', 'is', null)
      .executeTakeFirstOrThrow();
    if (Number(count) >= QR_LIMITS.CODES_MAX) {
      throw new DomainError(
        'conflict',
        `An organization has at most ${QR_LIMITS.CODES_MAX} QR codes. Delete one first.`,
      );
    }
    await trx
      .insertInto('qr.codes')
      .values({
        id,
        org_id: orgId,
        slug: newSlug(),
        name: input.name,
        target: input.target,
        target_url: input.target_url === null ? null : checkedUrl('target_url', input.target_url, context),
        enabled: input.enabled,
        origin: context.origin,
        ...input.sign,
      })
      .execute();
  });
  return getCode(tx, id, context.now);
}

export async function updateCode(
  tx: OrgTransaction,
  row: CodeView,
  change: CodeChange,
  context: ChangeContext,
): Promise<CodeView> {
  requireUrl(change.target ?? row.target, change.target_url === undefined ? row.target_url : change.target_url);
  const { sign, target_url, ...rest } = change;
  const set = Object.fromEntries(
    Object.entries({
      ...rest,
      ...sign,
      target_url: typeof target_url === 'string' ? checkedUrl('target_url', target_url, context) : target_url,
    }).filter(([, value]) => value !== undefined),
  );
  if (Object.keys(set).length === 0) return row;
  await scoped(tx, (trx) => trx.updateTable('qr.codes').set(set).where('id', '=', row.id).execute());
  const changed = await getCode(tx, row.id, context.now);
  if (changed.target !== row.target || changed.target_url !== row.target_url) {
    await scoped(tx, (trx) =>
      trx
        .insertInto('qr.target_changes')
        .values({
          org_id: row.org_id,
          code_id: row.id,
          actor: context.actor,
          old_target: row.target,
          old_url: row.target_url,
          new_target: changed.target,
          new_url: changed.target_url,
          at: context.now,
        })
        .execute(),
    );
  }
  return changed;
}

/** The row stays, so nobody is ever given an address that is on somebody's paper. */
export async function deleteCode(tx: OrgTransaction, id: string, now: Date): Promise<void> {
  await scoped(tx, (trx) => trx.updateTable('qr.codes').set({ deleted_at: now }).where('id', '=', id).execute());
}

/** The settings. For a change, `lock` holds off every other one, also the first, which has no row to lock yet. */
export async function getSettings(
  tx: OrgTransaction,
  lock?: { orgId: OrgId },
): Promise<{ profile_url: string | null }> {
  const row = await scoped(tx, async (trx) => {
    if (lock !== undefined) {
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`qr.org_settings:${lock.orgId}`}, 0))`.execute(trx);
    }
    return trx.selectFrom('qr.org_settings').select('profile_url').executeTakeFirst();
  });
  return { profile_url: row?.profile_url ?? null };
}

export async function setProfileUrl(
  tx: OrgTransaction,
  orgId: OrgId,
  old: string | null,
  typed: string | null,
  context: ChangeContext,
) {
  const profile_url = typed === null ? null : checkedUrl('profile_url', typed, context);
  if (profile_url === old) return { profile_url };
  await scoped(tx, async (trx) => {
    await trx
      .insertInto('qr.org_settings')
      .values({ org_id: orgId, profile_url })
      .onConflict((oc) => oc.column('org_id').doUpdateSet({ profile_url }))
      .execute();
    await trx
      .insertInto('qr.target_changes')
      .values({
        org_id: orgId,
        code_id: null,
        actor: context.actor,
        old_target: null,
        old_url: old,
        new_target: null,
        new_url: profile_url,
        at: context.now,
      })
      .execute();
  });
  return { profile_url };
}
