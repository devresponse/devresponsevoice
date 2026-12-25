// An in-memory KnowledgeService (W1-KNOW; 10.3 getOrgHours, getServices, searchKnowledge,
// noteUnansweredQuestion; 7.6) for the tests of the tool server, call setup, the runner, the dialer
// and the appointments service. Facts are seeded per organization: time zone, weekly hours, closures,
// services and FAQs (8 `orgs.timezone`, `org_facts`; IN-2). Knowledge passages are seeded as the
// answer to one query, or into a corpus searched by simple keyword match. Deterministic: service IDs
// come from a counter (`svc_1`, `svc_2`…) and every date and time from the clock it is given, which
// stands still at 2026-01-01T00:00:00Z when it is given none, never reading the system clock. Data is
// kept per organization (`tx.orgId`), so another organization's facts don't exist for a transaction (12).

import {
  type CallContext,
  type CallId,
  type DocumentId,
  type LocalDate,
  type LocalTime,
  moneyToJson,
  type OrgId,
  type OrgTransaction,
  type TimeZone,
  TimeZoneSchema,
} from '../common.ts';
import { KNOWLEDGE_SEARCH, SEARCH_KNOWLEDGE_MAX_TOKENS } from '../constants.ts';
import { DomainError } from '../domains/errors.ts';
import type {
  FindPassagesInput,
  FoundPassage,
  KnowledgeService,
  OfferedService,
  OrgClosure,
  OrgContext,
  OrgOpeningHours,
  OrgOpeningInterval,
} from '../domains/knowledge.ts';
import { referenceOpenAt } from '../hours.ts';
import {
  type GetOrgHoursOutput,
  type GetServicesOutput,
  knowledgeTokens,
  type NoteUnansweredQuestionInput,
  type SearchKnowledgeInput,
  type SearchKnowledgeOutput,
  ToolClosureSchema,
  type ToolNoInput,
  type ToolOkOutput,
  ToolOpeningIntervalSchema,
  type ToolPassage,
  ToolPassageSchema,
  type ToolService,
  ToolServiceSchema,
  type Weekday,
  weekdayOf,
} from '../tools.ts';
import { VendorError } from '../vendors/errors.ts';

/** Where the service's default clock stands still: 2026-01-01T00:00:00Z, a Thursday. */
const FAKE_KNOWLEDGE_EPOCH_MS = Date.UTC(2026, 0, 1);

/** What FakeKnowledgeService takes. */
export interface FakeKnowledgeServiceOptions {
  /**
   * The service's clock: getOrgHours' `today`, `today_weekday`, `now` and `open_now`, which closures
   * are still to come, and when a question was noted (10.3; QUESTIONS.md Q22). Default: stopped at
   * 2026-01-01T00:00:00Z, so that runs are deterministic; a test whose outcome depends on the time
   * gives a clock it can set.
   */
  now?: () => Date;
  /**
   * The time zone of an organization whose hours were never set. Every organization has one (8
   * `orgs.timezone`); this only fills the gap in a test that seeds none. Default `UTC`.
   */
  defaultTimeZone?: TimeZone;
  /** Whether the active search index can warm a space (`SearchIndex.can.warm`; 7.6 "Cold spaces"). Default true. */
  indexCanWarm?: boolean;
}

/** A question kept by noteUnansweredQuestion (10.3), as `FakeKnowledgeService.unansweredQuestions` reads it back. */
export interface FakeUnansweredQuestion {
  question: string;
  /** The call it was asked on (`ctx.callId`). */
  callId: CallId;
  /** When it was noted, by the fake's clock. */
  at: Date;
}

/**
 * KnowledgeService in memory (W1-KNOW).
 *
 * - getOrgHours and openingHours read the clock in the organization's time zone: `today`, its
 *   weekday (`today_weekday`), `now` (HH:MM, seconds dropped), and `open_now`, which is false all day
 *   on any local day a closure covers, its 00:00 entry included, and otherwise true from an interval's
 *   `opens` up to, not including, its `closes` on that weekday (QUESTIONS.md Q153; `24:00` is the end
 *   of the day, QUESTIONS.md Q22); on a day the clocks change it reads a repeated or skipped
 *   time as `referenceMayCall` does, through `referenceOpenAt`, so the two never disagree). Weekly hours come back sorted by day (Monday first), then by `opens`
 *   (QUESTIONS.md Q154); closures that ended before today are left out and the rest come nearest
 *   first.
 * - getServices lists the services in the order added, each priced in integer minor units, never
 *   negative, or null (ToolServiceSchema). findService finds one by ID, or by a name that exactly one
 *   service has, ignoring case and surrounding spaces.
 * - searchKnowledge answers a query's seeded answer (`setSearchAnswer`), matched ignoring case and
 *   runs of spaces, or else the corpus (`addPassage`, `addFaq`, and every service) ranked by how many
 *   of the query's keywords each passage holds (words of 3 letters or more, without common English and
 *   French function words), ties in the order seeded. It keeps the index's top KNOWLEDGE_SEARCH.TOP_K,
 *   then trims them to SEARCH_KNOWLEDGE_MAX_TOKENS by the contract's count (`knowledgeTokens`, 7.6;
 *   QUESTIONS.md Q151): whole passages, best first, while they fit, so nothing is cut while all of them
 *   fit; the first that doesn't fit is cut after its last whole word that fits, and nothing follows it.
 *   A best passage longer than the cap is cut, never dropped: within its first word when even that
 *   word is longer.
 * - warm warms an organization with at least one document (a seeded `document` passage; FAQs and
 *   services don't count, QUESTIONS.md Q152) while the index can warm. A failed warm-up throws inside
 *   the fake as the index would (a VendorError), and warm swallows it (7.6 "Cold spaces").
 *
 * A call context naming another organization than the transaction is a caller's bug and throws a
 * TypeError (QUESTIONS.md Q24).
 *
 * Test controls: `setHours`, `addService`, `addFaq`, `addPassage`, `setSearchAnswer`, `failNextSearch`,
 * `unansweredQuestions`, `warmed`, `failNextWarm`, `setIndexCanWarm`.
 */
export class FakeKnowledgeService implements KnowledgeService {
  readonly #now: () => Date;
  readonly #defaultTimeZone: TimeZone;
  #indexCanWarm: boolean;
  #nextServiceId = 1;
  #failedWarmUps = 0;
  readonly #warmed: OrgId[] = [];
  readonly #orgs = new Map<OrgId, OrgKnowledge>();

  constructor(options: FakeKnowledgeServiceOptions = {}) {
    this.#now = options.now ?? (() => new Date(FAKE_KNOWLEDGE_EPOCH_MS));
    this.#defaultTimeZone = TimeZoneSchema.parse(options.defaultTimeZone ?? 'UTC');
    this.#indexCanWarm = options.indexCanWarm ?? true;
  }

  async getOrgHours(tx: OrgTransaction, ctx: OrgContext, _input: ToolNoInput): Promise<GetOrgHoursOutput> {
    assertContextInTransaction(tx, ctx);
    const org = this.#read(tx.orgId);
    const here = wallClock(this.#now(), org.timeZone);
    return {
      time_zone: org.timeZone,
      today: here.date,
      today_weekday: here.weekday,
      now: here.time,
      open_now: referenceOpenAt({ timeZone: org.timeZone, weekly: org.weekly, closures: org.closures }, this.#now()),
      weekly: sortedWeekly(org.weekly),
      closures: upcomingClosures(org.closures, here.date).map((closure) => ({
        start_date: closure.startDate,
        end_date: closure.endDate,
        note: closure.note,
      })),
    };
  }

  async getServices(tx: OrgTransaction, ctx: OrgContext, _input: ToolNoInput): Promise<GetServicesOutput> {
    assertContextInTransaction(tx, ctx);
    return { services: this.#read(tx.orgId).services.map(toolService) };
  }

  async searchKnowledge(
    tx: OrgTransaction,
    ctx: CallContext,
    input: SearchKnowledgeInput,
  ): Promise<SearchKnowledgeOutput> {
    assertContextInTransaction(tx, ctx);
    const org = this.#read(tx.orgId);
    if (org.unavailableSearches > 0) {
      org.unavailableSearches -= 1;
      throw new DomainError('unavailable', "Knowledge search isn't answering right now. Offer to take a message.");
    }
    const ranked = org.answers.get(queryKey(input.query)) ?? keywordMatches(org, input.query);
    return { passages: trimToTokens(ranked.slice(0, KNOWLEDGE_SEARCH.TOP_K), SEARCH_KNOWLEDGE_MAX_TOKENS) };
  }

  /** The same search, whatever `keywordOnly` says: the fake has no vectors. A passage's title is its first line. */
  async findPassages(tx: OrgTransaction, input: FindPassagesInput): Promise<FoundPassage[]> {
    const org = this.#read(tx.orgId);
    if (org.unavailableSearches > 0) {
      org.unavailableSearches -= 1;
      throw new DomainError('unavailable', "Knowledge search isn't answering right now. Offer to take a message.");
    }
    const ranked = org.answers.get(queryKey(input.query)) ?? keywordMatches(org, input.query);
    return trimToTokens(ranked.slice(0, KNOWLEDGE_SEARCH.TOP_K), input.maxTokens).map((passage, i) => ({
      chunkId: `chk_fake_${i + 1}`,
      kind: passage.kind,
      documentId: passage.document_id,
      title: passage.text.split('\n')[0] ?? null,
      text: passage.text,
    }));
  }

  async noteUnansweredQuestion(
    tx: OrgTransaction,
    ctx: CallContext,
    input: NoteUnansweredQuestionInput,
  ): Promise<ToolOkOutput> {
    assertContextInTransaction(tx, ctx);
    this.#org(tx.orgId).questions.push({ question: input.question, callId: ctx.callId, at: this.#now() });
    return { ok: true };
  }

  async warm(tx: OrgTransaction): Promise<void> {
    const org = this.#orgs.get(tx.orgId);
    if (org === undefined || org.documents.size === 0 || !this.#indexCanWarm) return;
    try {
      this.#warmSpace(tx.orgId);
    } catch {
      // 7.6 "Cold spaces": a failed warm-up only slows the call's first search, so it is swallowed.
    }
  }

  async openingHours(tx: OrgTransaction): Promise<OrgOpeningHours> {
    const org = this.#read(tx.orgId);
    const today = wallClock(this.#now(), org.timeZone).date;
    return {
      timeZone: org.timeZone,
      weekly: sortedWeekly(org.weekly),
      closures: upcomingClosures(org.closures, today),
    };
  }

  async findService(tx: OrgTransaction, ref: string): Promise<OfferedService | null> {
    const services = this.#read(tx.orgId).services;
    const byId = services.find((service) => service.id === ref.trim());
    if (byId !== undefined) return structuredClone(byId);
    const [only, ...others] = services.filter((service) => nameKey(service.name) === nameKey(ref));
    return only !== undefined && others.length === 0 ? structuredClone(only) : null;
  }

  /**
   * Test control: sets the organization's time zone, weekly hours and closures, replacing earlier
   * ones (8 `orgs.timezone`; `org_facts` kinds hours and closure). `closures` may hold past ones, in any
   * order: the fake leaves out those that ended and sorts the rest, as the service does. The time zone
   * is checked with TimeZoneSchema (a zone that follows its region, in canonical case, never a fixed
   * offset) and each interval and closure with its tool schema (ToolOpeningIntervalSchema,
   * ToolClosureSchema); a bad one rejects with the ZodError.
   */
  setHours(orgId: OrgId, hours: OrgOpeningHours): void {
    const timeZone = TimeZoneSchema.parse(hours.timeZone);
    const weekly = hours.weekly.map((interval): OrgOpeningInterval => ToolOpeningIntervalSchema.parse(interval));
    const closures = hours.closures.map((closure): OrgClosure => {
      const checked = ToolClosureSchema.parse({
        start_date: closure.startDate,
        end_date: closure.endDate,
        note: closure.note,
      });
      return { startDate: checked.start_date, endDate: checked.end_date, note: checked.note };
    });
    const org = this.#org(orgId);
    org.timeZone = timeZone;
    org.weekly = weekly;
    org.closures = closures;
  }

  /**
   * Test control: adds a service after the organization's others (8 `org_facts` kind service; IN-2),
   * with the next ID, and answers it. It is checked as getServices shows it (ToolServiceSchema: a
   * price in integer minor units, never negative, with an ISO 4217 currency; a whole, positive
   * duration), a bad one rejecting with the ZodError, and keyword search finds it as a `service` passage.
   */
  addService(orgId: OrgId, service: Omit<OfferedService, 'id'>): OfferedService {
    const offered: OfferedService = { ...structuredClone(service), id: `svc_${this.#nextServiceId}` };
    ToolServiceSchema.parse(toolService(offered));
    this.#nextServiceId += 1;
    this.#org(orgId).services.push(offered);
    return structuredClone(offered);
  }

  /** Test control: adds an FAQ (8 `org_facts` kind faq; IN-2) to the corpus, as a `faq` passage of the question and its answer. */
  addFaq(orgId: OrgId, faq: { question: string; answer: string }): void {
    this.addPassage(orgId, { text: `${faq.question}\n${faq.answer}`, kind: 'faq', document_id: null });
  }

  /**
   * Test control: adds a passage to the organization's corpus, which keyword search reads for a query
   * with no seeded answer. A `document` passage names its document, which becomes one of the
   * organization's documents (for warm); `faq` and `service` passages name none. It is checked with
   * ToolPassageSchema, and a bad one rejects with the ZodError.
   */
  addPassage(orgId: OrgId, passage: ToolPassage): void {
    const checked = checkedPassage(passage);
    const org = this.#org(orgId);
    org.corpus.push(checked);
    if (checked.document_id !== null) org.documents.add(checked.document_id);
  }

  /**
   * Test control: makes `passages` the organization's matches for `query`, best first, as the index and
   * Postgres would answer it (7.6 "Search"), replacing an earlier answer to the same query. The query
   * is matched ignoring case and runs of spaces. Its `document` passages' documents become the
   * organization's documents (for warm). Each passage is checked with ToolPassageSchema, and a bad one
   * rejects with the ZodError.
   */
  setSearchAnswer(orgId: OrgId, query: string, passages: readonly ToolPassage[]): void {
    const checked = passages.map(checkedPassage);
    const org = this.#org(orgId);
    org.answers.set(queryKey(query), checked);
    for (const passage of checked) if (passage.document_id !== null) org.documents.add(passage.document_id);
  }

  /**
   * Test control: the organization's next search finds neither the index nor Postgres in time, so
   * searchKnowledge refuses it with `unavailable` (7.6 "Failover"). Calls add up.
   */
  failNextSearch(orgId: OrgId): void {
    this.#org(orgId).unavailableSearches += 1;
  }

  /** Test control: the questions noted in the organization, oldest first. Copies. */
  unansweredQuestions(orgId: OrgId): FakeUnansweredQuestion[] {
    return (this.#orgs.get(orgId)?.questions ?? []).map((question) => structuredClone(question));
  }

  /** Test control: the organizations whose index space was warmed, oldest first, once per warm-up (7.6 "Cold spaces"). */
  get warmed(): OrgId[] {
    return [...this.#warmed];
  }

  /**
   * Test control: the index's next warm-up fails with a VendorError (`unavailable`); warm swallows it
   * and warms nothing. Calls add up.
   */
  failNextWarm(): void {
    this.#failedWarmUps += 1;
  }

  /** Test control: whether the active index can warm a space (`SearchIndex.can.warm`; 7.6 "Cold spaces"). */
  setIndexCanWarm(can: boolean): void {
    this.#indexCanWarm = can;
  }

  /** The active index warms the organization's space, or throws as it would when a failure is planned. */
  #warmSpace(orgId: OrgId): void {
    if (this.#failedWarmUps > 0) {
      this.#failedWarmUps -= 1;
      throw new VendorError({
        kind: 'unavailable',
        adapter: 'fake-search-index',
        message: "The index didn't warm the space.",
      });
    }
    this.#warmed.push(orgId);
  }

  /** The organization's knowledge as stored, or an empty one, unstored, for an organization never seeded. */
  #read(orgId: OrgId): OrgKnowledge {
    return this.#orgs.get(orgId) ?? emptyKnowledge(this.#defaultTimeZone);
  }

  #org(orgId: OrgId): OrgKnowledge {
    let org = this.#orgs.get(orgId);
    if (org === undefined) {
      org = emptyKnowledge(this.#defaultTimeZone);
      this.#orgs.set(orgId, org);
    }
    return org;
  }
}

/** One organization's facts and knowledge in the fake. */
interface OrgKnowledge {
  timeZone: TimeZone;
  weekly: OrgOpeningInterval[];
  /** Every closure seeded, past ones included. */
  closures: OrgClosure[];
  /** In the organization's order. */
  services: OfferedService[];
  /** Passages for keyword search, in the order seeded. */
  corpus: ToolPassage[];
  /** Answers seeded per query, by `queryKey`. */
  answers: Map<string, ToolPassage[]>;
  documents: Set<DocumentId>;
  questions: FakeUnansweredQuestion[];
  /** Searches still to refuse with `unavailable`. */
  unavailableSearches: number;
}

function emptyKnowledge(timeZone: TimeZone): OrgKnowledge {
  return {
    timeZone,
    weekly: [],
    closures: [],
    services: [],
    corpus: [],
    answers: new Map(),
    documents: new Set(),
    questions: [],
    unavailableSearches: 0,
  };
}

// Hours -------------------------------------------------------------------------------------------

/** The organization's wall clock at one instant (QUESTIONS.md Q22). */
interface WallClock {
  date: LocalDate;
  /** HH:MM, seconds dropped. */
  time: LocalTime;
  weekday: Weekday;
}

/** Weekdays in the order the weekly hours are listed. */
const WEEKDAYS_FROM_MONDAY: readonly Weekday[] = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];

function wallClock(at: Date, timeZone: TimeZone): WallClock {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(at);
  const part = (type: Intl.DateTimeFormatPartTypes): string => {
    const found = parts.find((candidate) => candidate.type === type);
    if (found === undefined) throw new Error(`no ${type} in the formatted time`);
    return found.value;
  };
  const date = `${part('year')}-${part('month')}-${part('day')}`;
  return { date, time: `${part('hour')}:${part('minute')}`, weekday: weekdayOf(date) };
}

/** Closures that end today or later, nearest first (10.3 getOrgHours). Copies. */
function upcomingClosures(closures: readonly OrgClosure[], today: LocalDate): OrgClosure[] {
  return closures
    .filter((closure) => closure.endDate >= today)
    .sort((a, b) => compareText(a.startDate, b.startDate) || compareText(a.endDate, b.endDate))
    .map((closure) => ({ ...closure }));
}

/** The weekly hours, Monday first, each day's intervals by opening time. Copies. */
function sortedWeekly(weekly: readonly OrgOpeningInterval[]): OrgOpeningInterval[] {
  return weekly
    .map((interval) => ({ ...interval }))
    .sort(
      (a, b) =>
        WEEKDAYS_FROM_MONDAY.indexOf(a.day) - WEEKDAYS_FROM_MONDAY.indexOf(b.day) || compareText(a.opens, b.opens),
    );
}

/** Orders fixed-width dates and times (YYYY-MM-DD, HH:MM) by code unit, whatever the locale. */
function compareText(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

// Services ----------------------------------------------------------------------------------------

/** A service as getServices shows it (10.3; ToolServiceSchema). */
function toolService(service: OfferedService): ToolService {
  return {
    id: service.id,
    name: service.name,
    description: service.description,
    duration_minutes: service.durationMinutes,
    price: service.price === null ? null : moneyToJson(service.price),
    price_note: service.priceNote,
    booking: service.booking,
  };
}

/** A service as keyword search finds it. */
function servicePassage(service: OfferedService): ToolPassage {
  const details = [service.description, service.priceNote].filter((detail): detail is string => detail !== null);
  return { text: [service.name, ...details].join('. '), kind: 'service', document_id: null };
}

/** A service name compared ignoring case and surrounding spaces (knowledge.ts findService). */
function nameKey(name: string): string {
  return name.normalize('NFC').trim().toLowerCase();
}

// Search ------------------------------------------------------------------------------------------

/** Common function words of English and French, which keyword search ignores. */
const STOP_WORDS = new Set([
  'about',
  'all',
  'and',
  'any',
  'are',
  'but',
  'can',
  'could',
  'did',
  'does',
  'for',
  'from',
  'has',
  'have',
  'how',
  'not',
  'our',
  'that',
  'the',
  'there',
  'this',
  'was',
  'were',
  'what',
  'when',
  'where',
  'which',
  'who',
  'why',
  'will',
  'with',
  'would',
  'you',
  'your',
  'aux',
  'avec',
  'avez',
  'comment',
  'dans',
  'des',
  'est',
  'les',
  'nos',
  'par',
  'pas',
  'pour',
  'quand',
  'que',
  'qui',
  'quoi',
  'sur',
  'une',
  'votre',
  'vous',
]);

/** A seeded query's key: its text ignoring case and runs of spaces. */
function queryKey(query: string): string {
  return query.normalize('NFC').trim().replace(/\s+/g, ' ').toLowerCase();
}

function keywordsOf(text: string): Set<string> {
  const words =
    text
      .normalize('NFC')
      .toLowerCase()
      .match(/[\p{L}\p{N}]+/gu) ?? [];
  return new Set(words.filter((word) => word.length >= 3 && !STOP_WORDS.has(word)));
}

/** The corpus and the services, by how many of the query's keywords each holds, ties in seeding order. */
function keywordMatches(org: OrgKnowledge, query: string): ToolPassage[] {
  const wanted = keywordsOf(query);
  return [...org.corpus, ...org.services.map(servicePassage)]
    .map((passage, order) => {
      const held = keywordsOf(passage.text);
      return { passage, order, score: [...wanted].filter((word) => held.has(word)).length };
    })
    .filter((candidate) => candidate.score > 0)
    .sort((a, b) => b.score - a.score || a.order - b.order)
    .map((candidate) => ({ ...candidate.passage }));
}

/**
 * Best first, whole passages while their `knowledgeTokens` fit `budget`; the first that doesn't is cut
 * after its last whole word that fits, and nothing follows it (7.6 "trimmed to 380 tokens"). The best
 * passage is never dropped: when not even its first word fits, it is cut within that word.
 */
function trimToTokens(passages: readonly ToolPassage[], budget: number): ToolPassage[] {
  const kept: ToolPassage[] = [];
  let left = budget;
  for (const passage of passages) {
    const tokens = knowledgeTokens(passage.text);
    if (tokens <= left) {
      kept.push({ ...passage });
      left -= tokens;
      continue;
    }
    let start = longestStart(passage.text, wordEnds(passage.text), left);
    if (start.length === 0 && kept.length === 0) start = longestStart(passage.text, codePointEnds(passage.text), left);
    if (start.length > 0) kept.push({ ...passage, text: start });
    break;
  }
  return kept;
}

/**
 * The longest start of `text` that ends at one of `ends` (offsets, ascending) and has at most `budget`
 * tokens by `knowledgeTokens`; empty when none fits. A longer start never has fewer tokens, so the
 * starts that fit come first and a binary search finds the last of them.
 */
function longestStart(text: string, ends: readonly number[], budget: number): string {
  let best = '';
  let low = 0;
  let high = ends.length - 1;
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    const start = text.slice(0, ends[middle]);
    if (knowledgeTokens(start) <= budget) {
      best = start;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  return best;
}

/** Where each whitespace-separated word of `text` ends, as UTF-16 offsets. */
function wordEnds(text: string): number[] {
  return Array.from(text.matchAll(/\S+/g), (word) => word.index + word[0].length);
}

/** Where each code point of `text` ends, as UTF-16 offsets, so a cut never splits a surrogate pair. */
function codePointEnds(text: string): number[] {
  const ends: number[] = [];
  let offset = 0;
  for (const codePoint of text) {
    offset += codePoint.length;
    ends.push(offset);
  }
  return ends;
}

/**
 * A passage as seeded, checked with ToolPassageSchema: a `document` passage names its document, and FAQ
 * and service passages name none. A bad one rejects with the ZodError.
 */
function checkedPassage(passage: ToolPassage): ToolPassage {
  return ToolPassageSchema.parse(passage);
}

/** The call context and the transaction name one organization (QUESTIONS.md Q24). */
function assertContextInTransaction(tx: OrgTransaction, ctx: OrgContext): void {
  if (ctx.orgId !== tx.orgId) {
    throw new TypeError(`the call context is for ${ctx.orgId} but the transaction runs as ${tx.orgId} (Q24)`);
  }
}
