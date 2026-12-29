// Chat widgets (design 21.4): the organization's own, and what a visitor may see of one by its key.

import { randomBytes } from 'node:crypto';
import {
  type ChatAnswerLevel,
  type ChatWidgetPublic,
  DomainError,
  type OrgId,
  type OrgTransaction,
} from '@devresponse/voice-contracts';
import { newId } from '@devresponse/voice-core';
import { type VoiceDatabase, withPlatform } from '@devresponse/voice-db';
import type { Kysely, Selectable } from 'kysely';
import { scoped } from './scope.ts';
import type { ChatWidgetsTable, WidgetTexts } from './tables.ts';
import { WORDS } from './texts.ts';

export type WidgetRow = Selectable<ChatWidgetsTable>;

export interface WidgetInput {
  name: string;
  agent_id: string | null;
  websites: string[];
  color: string;
  texts: WidgetTexts[];
  answer_level: ChatAnswerLevel;
  enabled: boolean;
}

const notFound = () => new DomainError('not_found', 'No chat widget with that ID in this organization.');

export function widgetJson(row: WidgetRow) {
  return {
    id: row.id,
    key: row.public_key,
    name: row.name,
    agent_id: row.agent_id,
    websites: row.websites,
    color: row.color,
    texts: row.texts,
    answer_level: row.answer_level,
    enabled: row.enabled,
    created_at: row.created_at.toISOString(),
    updated_at: row.updated_at.toISOString(),
  };
}

async function requireAgent(tx: OrgTransaction, id: string | null | undefined): Promise<void> {
  if (id === null || id === undefined) return;
  const agent = await scoped(tx, (trx) =>
    trx.selectFrom('core.agents').select('id').where('id', '=', id).where('deleted_at', 'is', null).executeTakeFirst(),
  );
  if (agent === undefined) throw new DomainError('invalid_input', 'agent_id is not an agent of this organization.');
}

export async function listWidgets(tx: OrgTransaction, options: { limit: number; after?: string }) {
  const rows = await scoped(tx, (trx) => {
    let query = trx
      .selectFrom('chat.widgets')
      .selectAll()
      .where('deleted_at', 'is', null)
      .orderBy('id')
      .limit(options.limit + 1);
    if (options.after !== undefined) query = query.where('id', '>', options.after);
    return query.execute();
  });
  const items = rows.slice(0, options.limit);
  return { items, nextAfter: rows.length > options.limit ? (items.at(-1)?.id ?? null) : null };
}

export async function createWidget(tx: OrgTransaction, orgId: OrgId, input: WidgetInput): Promise<WidgetRow> {
  await requireAgent(tx, input.agent_id);
  return scoped(tx, (trx) =>
    trx
      .insertInto('chat.widgets')
      .values({
        ...input,
        texts: JSON.stringify(input.texts),
        id: newId('chatWidget'),
        org_id: orgId,
        public_key: `wk_${randomBytes(18).toString('base64url')}`,
      })
      .returningAll()
      .executeTakeFirstOrThrow(),
  );
}

/** The widget, locked for a change when `lock` is set. */
export async function getWidget(tx: OrgTransaction, id: string, lock = false): Promise<WidgetRow> {
  const row = await scoped(tx, (trx) => {
    let query = trx.selectFrom('chat.widgets').selectAll().where('id', '=', id).where('deleted_at', 'is', null);
    if (lock) query = query.forUpdate();
    return query.executeTakeFirst();
  });
  if (row === undefined) throw notFound();
  return row;
}

export async function updateWidget(
  tx: OrgTransaction,
  row: WidgetRow,
  change: { [K in keyof WidgetInput]?: WidgetInput[K] | undefined },
): Promise<WidgetRow> {
  await requireAgent(tx, change.agent_id);
  const { texts, ...rest } = change;
  const set = {
    ...Object.fromEntries(Object.entries(rest).filter(([, value]) => value !== undefined)),
    ...(texts === undefined ? {} : { texts: JSON.stringify(texts) }),
  };
  if (Object.keys(set).length === 0) return row;
  return scoped(tx, (trx) =>
    trx.updateTable('chat.widgets').set(set).where('id', '=', row.id).returningAll().executeTakeFirstOrThrow(),
  );
}

export async function deleteWidget(tx: OrgTransaction, row: WidgetRow, now: Date): Promise<void> {
  await scoped(tx, async (trx) => {
    const app = await trx
      .selectFrom('chat.channels')
      .select('name')
      .where('widget_id', '=', row.id)
      .limit(1)
      .executeTakeFirst();
    if (app !== undefined) {
      throw new DomainError(
        'conflict',
        `${app.name} answers with this widget. Disconnect it, or give it another widget.`,
      );
    }
    await trx.updateTable('chat.widgets').set({ deleted_at: now }).where('id', '=', row.id).execute();
  });
}

/** A widget that may be shown now, with what its organization is called. */
export interface LiveWidget {
  widget: WidgetRow;
  orgId: OrgId;
  orgName: string;
}

/**
 * The widget with this public key, looked up as the platform to find its organization (21.5). Null when
 * there is none, it is off or deleted, or its organization is suspended or deleted: a visitor isn't told
 * which.
 */
export async function liveWidget(db: Kysely<VoiceDatabase>, key: string): Promise<LiveWidget | null> {
  return withPlatform(db, async (tx) => {
    const row = await scoped(tx, (trx) =>
      trx
        .selectFrom('chat.widgets as w')
        .innerJoin('core.orgs as orgs', 'orgs.id', 'w.org_id')
        .selectAll('w')
        .select('orgs.name as org_name')
        .where('w.public_key', '=', key)
        .where('w.enabled', '=', true)
        .where('w.deleted_at', 'is', null)
        .where('orgs.kit_status', '=', 'active')
        .where('orgs.operator_suspended_at', 'is', null)
        .executeTakeFirst(),
    );
    if (row === undefined) return null;
    const { org_name, ...widget } = row;
    return { widget, orgId: widget.org_id as OrgId, orgName: org_name };
  });
}

export function publicWidgetJson(live: LiveWidget, siteKey: string | null): ChatWidgetPublic {
  return {
    key: live.widget.public_key,
    color: live.widget.color,
    texts: live.widget.texts.map((own) => ({
      language: own.language,
      title: own.title ?? WORDS[own.language].title,
      greeting: own.greeting ?? WORDS[own.language].greeting(live.orgName),
      suggestions: own.suggestions,
    })),
    human_check_site_key: siteKey,
  };
}

/** Whether a browser's `Origin` is one of the widget's websites, by the rule of CSP's `frame-ancestors`. */
export function allowsWebsite(websites: readonly string[], origin: string): boolean {
  return websites.some((website) => {
    if (website === origin) return true;
    const [scheme, domain] = website.split('://*');
    return domain !== undefined && origin.startsWith(`${scheme}://`) && origin.endsWith(domain);
  });
}
