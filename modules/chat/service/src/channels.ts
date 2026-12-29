// An organization's accounts in messaging apps (design 21.7 step 4; contracts Q277): connecting one to
// a widget, and finding it again from a webhook. What people write there is app-chats.ts's.
//
// No transaction is open while the app is asked: a connection is stored first, so its address answers
// as soon as the app knows it, and removed again when the app refuses.

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  ApiProblem,
  domain,
  fieldError,
  openRowSecret,
  type Services,
  sealRowSecret,
} from '@devresponse/voice-api-kit';
import {
  type ChatChannelAdapter,
  type ChatChannelKind,
  DomainError,
  isVendorError,
  type OrgId,
  type OrgTransaction,
} from '@devresponse/voice-contracts';
import { newId } from '@devresponse/voice-core';
import { type VoiceDatabase, withOrg, withPlatform } from '@devresponse/voice-db';
import type { Kysely, Selectable } from 'kysely';
import { CHAT_EVENTS, emitConversation } from './events.ts';
import { chatRuntime } from './runtime.ts';
import { scoped } from './scope.ts';
import type { ChatChannelsTable } from './tables.ts';
import { getWidget } from './widgets.ts';
export type ChannelRow = Selectable<ChatChannelsTable>;

/** What `secrets_ciphertext` holds. */
interface ChannelSecrets {
  key: string;
  /** The webhook's: kept, so a repaired connection has the secret `secret_hash` knows. */
  secret: string;
}

const sha256 = (value: string): Buffer => createHash('sha256').update(value).digest();
/** The KeyWrapper context of a connection's secrets: it binds them to that row. */
const rowOf = (id: string) => ({ table: 'chat.channels', id });

export function channelJson(row: ChannelRow) {
  return {
    id: row.id,
    kind: row.kind,
    widget_id: row.widget_id,
    name: row.name,
    url: row.url,
    key_last4: row.key_last4,
    failed_at: row.failed_at?.toISOString() ?? null,
    created_at: row.created_at.toISOString(),
    updated_at: row.updated_at.toISOString(),
  };
}

export function channelAdapter(s: Services, kind: ChatChannelKind): ChatChannelAdapter {
  return chatRuntime(s).channels[kind];
}

export async function channelSecrets(s: Services, row: ChannelRow): Promise<ChannelSecrets> {
  return JSON.parse(await openRowSecret(domain(s, 'keys'), rowOf(row.id), row.secrets_ciphertext)) as ChannelSecrets;
}

async function seal(s: Services, id: string, secrets: ChannelSecrets): Promise<Buffer> {
  return Buffer.from(await sealRowSecret(domain(s, 'keys'), rowOf(id), JSON.stringify(secrets)));
}

/** Asks the app about a key, and turns its refusal into what the person who typed the key can act on. */
async function asking<T>(s: Services, orgId: string, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (!isVendorError(error)) throw error;
    s.logger.warn('chat: a messaging app refused a connection', { org_id: orgId, kind: error.kind, error });
    if (error.kind === 'auth') {
      throw new ApiProblem('invalid_input', {
        detail: 'The app refuses this key.',
        errors: [fieldError('json', ['key'], 'The app refuses this key. Copy it again.')],
      });
    }
    throw new ApiProblem('unavailable', { detail: "The app couldn't be connected now. Try again in a few minutes." });
  }
}

function webhookUrl(s: Services, routeToken: string): string {
  const origin = chatRuntime(s).publicOrigin;
  if (origin === undefined) {
    throw new ApiProblem('unavailable', {
      detail: 'VOICE_PUBLIC_ORIGIN is not set on this server, so an app has nowhere to send its messages.',
    });
  }
  return `${origin}/hooks/chat/${routeToken}`;
}

const notFound = () => new DomainError('not_found', 'No messaging app connection with that ID in this organization.');

export async function getChannel(tx: OrgTransaction, id: string, lock = false): Promise<ChannelRow> {
  const row = await scoped(tx, (trx) => {
    let query = trx.selectFrom('chat.channels').selectAll().where('id', '=', id);
    if (lock) query = query.forUpdate();
    return query.executeTakeFirst();
  });
  if (row === undefined) throw notFound();
  return row;
}

export async function listChannels(tx: OrgTransaction, options: { limit: number; after?: string }) {
  const rows = await scoped(tx, (trx) => {
    let query = trx
      .selectFrom('chat.channels')
      .selectAll()
      .orderBy('id')
      .limit(options.limit + 1);
    if (options.after !== undefined) query = query.where('id', '>', options.after);
    return query.execute();
  });
  const items = rows.slice(0, options.limit);
  return { items, nextAfter: rows.length > options.limit ? (items.at(-1)?.id ?? null) : null };
}

export async function connectChannel(
  s: Services,
  orgId: OrgId,
  input: { kind: ChatChannelKind; widget_id: string; key: string },
): Promise<ChannelRow> {
  const adapter = channelAdapter(s, input.kind);
  const routeToken = randomBytes(24).toString('base64url');
  const secret = randomBytes(32).toString('base64url');
  const url = webhookUrl(s, routeToken);
  const account = await asking(s, orgId, () => adapter.account(input.key));
  const id = newId('chatChannel');
  const sealed = await seal(s, id, { key: input.key, secret });
  const row = await withOrg(s.db, orgId, async (tx) => {
    await getWidget(tx, input.widget_id, true);
    return scoped(tx, (trx) =>
      trx
        .insertInto('chat.channels')
        .values({
          id,
          org_id: orgId,
          widget_id: input.widget_id,
          kind: input.kind,
          account_id: account.id,
          name: account.name,
          url: account.url,
          secrets_ciphertext: sealed,
          key_last4: input.key.slice(-4),
          route_token: routeToken,
          secret_hash: sha256(secret),
        })
        .returningAll()
        .executeTakeFirstOrThrow(),
    );
  }).catch((error: unknown) => {
    // Any organization's: whoever has the key may know that the account is in use.
    if ((error as { code?: unknown } | null)?.code !== '23505') throw error;
    throw new DomainError('conflict', `${account.name} is connected already. Disconnect it there first.`);
  });
  try {
    await asking(s, orgId, () => adapter.listen(input.key, { url, secret }));
  } catch (error) {
    await withOrg(s.db, orgId, (tx) =>
      scoped(tx, (trx) => trx.deleteFrom('chat.channels').where('id', '=', id).execute()),
    );
    throw error;
  }
  return row;
}

/** `check` sees the row as it is, for If-Match, before anything changes. */
export async function changeChannel(
  s: Services,
  orgId: OrgId,
  id: string,
  change: { widget_id?: string | undefined; key?: string | undefined },
  check: (row: ChannelRow) => void,
): Promise<ChannelRow> {
  const before = await withOrg(s.db, orgId, (tx) => getChannel(tx, id));
  check(before);
  let set: Partial<Pick<ChannelRow, 'name' | 'url' | 'secrets_ciphertext' | 'key_last4' | 'failed_at'>> = {};
  const { key } = change;
  if (key !== undefined) {
    const adapter = channelAdapter(s, before.kind);
    const url = webhookUrl(s, before.route_token);
    const account = await asking(s, orgId, () => adapter.account(key));
    if (account.id !== before.account_id) {
      const detail = `This is the key of ${account.name}, another account. Connect that one by itself.`;
      throw new ApiProblem('invalid_input', { detail, errors: [fieldError('json', ['key'], detail)] });
    }
    const { secret } = await channelSecrets(s, before);
    await asking(s, orgId, () => adapter.listen(key, { url, secret }));
    set = {
      name: account.name,
      url: account.url,
      secrets_ciphertext: await seal(s, id, { key, secret }),
      key_last4: key.slice(-4),
      failed_at: null,
    };
  }
  return withOrg(s.db, orgId, async (tx) => {
    const row = await getChannel(tx, id, true);
    check(row);
    const { widget_id } = change;
    if (widget_id !== undefined && widget_id !== row.widget_id) {
      await getWidget(tx, widget_id, true);
      // Somebody who wrote before goes on in the same conversation, with the new widget's answers. Each
      // conversation moved is emitted as chat.conversation.updated.v1 (its widget_id), as any other change.
      await scoped(tx, async (db) => {
        const moved = await db
          .updateTable('chat.conversations')
          .set({ widget_id })
          .where('channel_id', '=', id)
          .returning('id')
          .execute();
        for (const conversation of moved.sort((a, b) => (a.id < b.id ? -1 : 1))) {
          await emitConversation(tx, db, CHAT_EVENTS.conversationUpdated, conversation.id);
        }
      });
      set = { ...set, ...{ widget_id } };
    }
    if (Object.keys(set).length === 0) return row;
    return scoped(tx, (db) =>
      db.updateTable('chat.channels').set(set).where('id', '=', id).returningAll().executeTakeFirstOrThrow(),
    );
  });
}

export async function disconnectChannel(
  s: Services,
  orgId: OrgId,
  id: string,
  check: (row: ChannelRow) => void,
): Promise<void> {
  const row = await withOrg(s.db, orgId, (tx) => getChannel(tx, id));
  check(row);
  try {
    await channelAdapter(s, row.kind).stop((await channelSecrets(s, row)).key);
  } catch (error) {
    // A key that no longer works, or an app that is down, doesn't keep the connection: its messages get a 404.
    s.logger.warn('chat: a messaging app was not told that it is disconnected', {
      org_id: orgId,
      channel_id: id,
      error,
    });
  }
  await withOrg(s.db, orgId, (tx) =>
    scoped(tx, (trx) => trx.deleteFrom('chat.channels').where('id', '=', id).execute()),
  );
}

/** Whether the app takes the key now: noted when that changes. */
export async function noteChannel(tx: OrgTransaction, id: string, failedAt: Date | null): Promise<void> {
  await scoped(tx, (trx) =>
    trx
      .updateTable('chat.channels')
      .set({ failed_at: failedAt })
      .where('id', '=', id)
      .where('failed_at', failedAt === null ? 'is not' : 'is', null)
      .execute(),
  );
}

/** A webhook's connection, looked up as the platform to find its organization (21.5). */
export async function channelByRoute(
  db: Kysely<VoiceDatabase>,
  routeToken: string,
): Promise<{ channel: ChannelRow; live: boolean } | null> {
  return withPlatform(db, async (tx) => {
    const row = await scoped(tx, (trx) =>
      trx
        .selectFrom('chat.channels as ch')
        .innerJoin('chat.widgets as w', (join) =>
          join.onRef('w.org_id', '=', 'ch.org_id').onRef('w.id', '=', 'ch.widget_id'),
        )
        .innerJoin('core.orgs as orgs', 'orgs.id', 'ch.org_id')
        .selectAll('ch')
        .select(['w.enabled', 'w.deleted_at', 'orgs.kit_status', 'orgs.operator_suspended_at'])
        .where('ch.route_token', '=', routeToken)
        .executeTakeFirst(),
    );
    if (row === undefined) return null;
    const { enabled, deleted_at, kit_status, operator_suspended_at, ...channel } = row;
    return {
      channel,
      live: enabled && deleted_at === null && kit_status === 'active' && operator_suspended_at === null,
    };
  });
}

export function isChannelSecret(row: ChannelRow, value: string): boolean {
  return timingSafeEqual(sha256(value), row.secret_hash);
}
