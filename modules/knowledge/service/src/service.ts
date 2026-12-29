// The KnowledgeService (contracts domains/knowledge.ts; design 10.3, 7.6; 20.5 W1-KNOW): the facts
// tools getOrgHours and getServices, noteUnansweredQuestion, openingHours and findService over
// `knowledge.facts`, and searchKnowledge and warm over the knowledge base (src/search.ts). Every method runs
// in the organization's transaction it is given, so it reads only that organization's rows (12).

import type { DomainServices } from '@devresponse/voice-api-kit';
import {
  type AdapterLookup,
  type CallContext,
  type FindPassagesInput,
  type FoundPassage,
  type GetOrgHoursOutput,
  type GetServicesOutput,
  type KnowledgeService,
  type NoteUnansweredQuestionInput,
  type OfferedService,
  type OrgContext,
  type OrgOpeningHours,
  type OrgTransaction,
  referenceOpenAt,
  type SearchKnowledgeInput,
  type SearchKnowledgeOutput,
  type ToolNoInput,
  type ToolOkOutput,
} from '@devresponse/voice-contracts';
import { type Logger, newPrefixedId } from '@devresponse/voice-core';
import { emit } from '@devresponse/voice-db';
import { scoped } from './db.ts';
import { closureOf, FactStore, offeredService, toolServiceOf } from './facts.ts';
import { sortedWeekly, upcomingClosures, wallClock } from './hours.ts';
import { KnowledgeSearch } from './search.ts';

/** The prefix of an unanswered question's ID (core ID_PREFIXES has none yet; QUESTIONS.md Q1). */
export const UNANSWERED_QUESTION_ID_PREFIX = 'unq';

/**
 * What `createKnowledgeService` takes (AGENTS.md "Services"): the server's clock and logger, and for
 * searchKnowledge and warm the adapter lookup and the other packages' services, of which they read
 * `failover` when they run. The server's `Services` object is one: `createKnowledgeService(services)`.
 * Without `adapters` and `domains`, searchKnowledge answers `unavailable` and warm does nothing.
 */
export interface KnowledgeServiceOptions {
  now: () => Date;
  logger?: Logger;
  adapters?: AdapterLookup;
  domains?: Partial<DomainServices>;
}

export class PgKnowledgeService implements KnowledgeService {
  readonly #now: () => Date;
  readonly #facts: FactStore;
  readonly #search: KnowledgeSearch;

  constructor(options: KnowledgeServiceOptions) {
    this.#now = options.now;
    const logger = options.logger;
    this.#facts = new FactStore({
      now: options.now,
      onBadRow: (row) => logger?.error('knowledge.fact_unreadable', { fact_id: row.id, kind: row.kind }),
    });
    this.#search = new KnowledgeSearch({
      now: options.now,
      logger,
      adapters: options.adapters,
      domains: options.domains,
    });
  }

  async getOrgHours(tx: OrgTransaction, ctx: OrgContext, _input: ToolNoInput): Promise<GetOrgHoursOutput> {
    assertContextInTransaction(tx, ctx);
    const now = this.#now();
    const hours = await this.#hours(tx);
    const here = wallClock(now, hours.timeZone);
    return {
      time_zone: hours.timeZone,
      today: here.date,
      today_weekday: here.weekday,
      now: here.time,
      open_now: referenceOpenAt(hours, now),
      weekly: sortedWeekly(hours.weekly),
      closures: upcomingClosures(hours.closures, here.date).map((closure) => ({
        start_date: closure.startDate,
        end_date: closure.endDate,
        note: closure.note,
      })),
    };
  }

  async getServices(tx: OrgTransaction, ctx: OrgContext, _input: ToolNoInput): Promise<GetServicesOutput> {
    assertContextInTransaction(tx, ctx);
    const services = await this.#facts.list(tx, 'service');
    return { services: services.map((fact) => toolServiceOf(offeredService(fact))) };
  }

  async searchKnowledge(
    tx: OrgTransaction,
    ctx: CallContext,
    input: SearchKnowledgeInput,
  ): Promise<SearchKnowledgeOutput> {
    assertContextInTransaction(tx, ctx);
    return { passages: await this.#search.search(tx, input.query) };
  }

  async findPassages(tx: OrgTransaction, input: FindPassagesInput): Promise<FoundPassage[]> {
    return this.#search.passages(tx, input);
  }

  async noteUnansweredQuestion(
    tx: OrgTransaction,
    ctx: CallContext,
    input: NoteUnansweredQuestionInput,
  ): Promise<ToolOkOutput> {
    assertContextInTransaction(tx, ctx);
    // `created_at` is the transaction's own time, as for facts: questions noted one after another
    // list in that order even while a test's clock stands still. The question belongs to the call it
    // was asked on (source `calls`), and goes out as knowledge.question.unanswered.v1.
    await scoped(tx, async (db) => {
      const row = await db
        .insertInto('knowledge.unanswered_questions')
        .values({
          id: newPrefixedId(UNANSWERED_QUESTION_ID_PREFIX, this.#now().getTime()),
          org_id: tx.orgId,
          source_module: 'calls',
          source_id: ctx.callId,
          question: input.question,
        })
        .returning(['id', 'created_at'])
        .executeTakeFirstOrThrow();
      await emit(tx, {
        type: 'knowledge.question.unanswered.v1',
        aggregateType: 'question',
        aggregateId: row.id,
        aggregateVersion: 1,
        payload: {
          question_id: row.id,
          agent_id: ctx.agentId,
          source_module: 'calls',
          source_id: ctx.callId,
          question: input.question,
          created_at: new Date(row.created_at).toISOString(),
        },
      });
    });
    return { ok: true };
  }

  async warm(tx: OrgTransaction): Promise<void> {
    await this.#search.warm(tx);
  }

  async openingHours(tx: OrgTransaction): Promise<OrgOpeningHours> {
    const hours = await this.#hours(tx);
    const today = wallClock(this.#now(), hours.timeZone).date;
    return {
      timeZone: hours.timeZone,
      weekly: sortedWeekly(hours.weekly),
      closures: upcomingClosures(hours.closures, today),
    };
  }

  async findService(tx: OrgTransaction, ref: string): Promise<OfferedService | null> {
    const services = (await this.#facts.list(tx, 'service')).map(offeredService);
    const byId = services.find((service) => service.id === ref.trim());
    if (byId !== undefined) return byId;
    const named = services.filter((service) => nameKey(service.name) === nameKey(ref));
    return named.length === 1 ? (named[0] ?? null) : null;
  }

  /** The time zone, the weekly hours and every closure, past ones included. */
  async #hours(tx: OrgTransaction): Promise<OrgOpeningHours> {
    // One after the other: the transaction is one connection.
    const { timeZone } = await this.#facts.timeZone(tx);
    const hours = await this.#facts.hours(tx);
    const closures = await this.#facts.list(tx, 'closure');
    return {
      timeZone,
      weekly: (hours?.payload.weekly ?? []) as OrgOpeningHours['weekly'],
      closures: closures.map(closureOf),
    };
  }
}

/** The `knowledge` service (AGENTS.md "Services"; contracts ToolServices). */
export function createKnowledgeService(options: KnowledgeServiceOptions): PgKnowledgeService {
  return new PgKnowledgeService(options);
}

/** A service name compared ignoring case and surrounding spaces (contracts KnowledgeService.findService). */
function nameKey(name: string): string {
  return name.normalize('NFC').trim().toLowerCase();
}

/** The call context and the transaction name one organization (contracts QUESTIONS.md Q24). */
function assertContextInTransaction(tx: OrgTransaction, ctx: OrgContext): void {
  if (ctx.orgId !== tx.orgId) {
    throw new TypeError(`the call context is for ${ctx.orgId} but the transaction runs as ${tx.orgId} (Q24)`);
  }
}
