// The organization's facts and knowledge base (W1-KNOW), as the tools and other domains reach them
// (20.1 row 7). Facts are the `org_facts` rows of kind hours, closure, service and faq (8; IN-2); the
// knowledge base is the organization's documents, FAQs and services, chunked and indexed (7.6, 7.7).

import type {
  CallContext,
  ChunkId,
  DocumentId,
  LocalDate,
  LocalTime,
  Money,
  OrgId,
  OrgTransaction,
  ServiceId,
  TimeZone,
} from '../common.ts';
import type {
  GetOrgHoursOutput,
  GetServicesOutput,
  NoteUnansweredQuestionInput,
  SearchKnowledgeInput,
  SearchKnowledgeOutput,
  ServiceBooking,
  ToolNoInput,
  ToolOkOutput,
  Weekday,
} from '../tools.ts';

/** One opening interval of the weekly hours (8 `org_facts` kind hours; 10.3 getOrgHours). */
export interface OrgOpeningInterval {
  day: Weekday;
  opens: LocalTime;
  /**
   * After `opens`. Open from `opens` up to, not including, `closes`, by the organization's wall
   * clock: 17:00 closes at 17:00:00 (QUESTIONS.md Q153). `24:00` is midnight at the end of the day;
   * hours past midnight continue in the next day's entry from 00:00 (QUESTIONS.md Q22).
   *
   * On a day the clocks change, each end is one instant, and the interval is open for the whole
   * span between the two (QUESTIONS.md Q153): a time the clocks repeat (01:30 when they go back
   * from 02:00 to 01:00) is its first pass, and a time the clocks skip (02:30 when they jump from
   * 02:00 to 03:00) is moved later by the jump, to 03:30. So an interval never opens twice, and it
   * is never open for longer or shorter than its two ends say. getOrgHours' `open_now`, mayCall's
   * window and call setup's hours check all read it this way, so they agree on every instant.
   */
  closes: LocalTime | '24:00';
}

/**
 * Days the organization is closed, such as a holiday, overriding the weekly hours (8 `org_facts`
 * kind closure; IN-2). Every local day from `startDate` to `endDate` is closed from 00:00 to 24:00:
 * the evening before `startDate` keeps its own hours up to 24:00, and the 00:00 entry that continues
 * it is closed. The day after `endDate` keeps all its hours, a 00:00 entry that continues the
 * closure's last evening included (QUESTIONS.md Q153).
 */
export interface OrgClosure {
  startDate: LocalDate;
  /** The last day closed, inclusive. */
  endDate: LocalDate;
  /** Why, such as "Christmas"; null when not given. */
  note: string | null;
}

/**
 * The organization's opening hours, local to its time zone (8 `orgs.timezone`, `org_facts`): what
 * the dialer passes to mayCall's window check (11.2 step 5: "narrowed by ... its opening hours",
 * closures counting as holidays) and what call setup's hours check reads (20.5 W1-SETUP). Both read
 * it as getOrgHours' `open_now` does, by OrgOpeningInterval's and OrgClosure's rules, a day the
 * clocks skip or repeat a time included (QUESTIONS.md Q153).
 */
export interface OrgOpeningHours {
  timeZone: TimeZone;
  /**
   * One entry per opening interval: a day with a lunch break has two, and a day with none is closed.
   * Empty when the organization set no hours: it is never open.
   */
  weekly: OrgOpeningInterval[];
  /** Closures that end today or later, at the organization, nearest first. */
  closures: OrgClosure[];
}

/**
 * A service the organization offers (8 `org_facts` kind service; IN-2), in process. getServices
 * shows it as a ToolService, so a service is stored only when ToolServiceSchema accepts what
 * getServices would show (W1-KNOW's facts endpoints refuse anything else with 422): one bad row must
 * never make every getServices call answer `unavailable`.
 */
export interface OfferedService {
  id: ServiceId;
  name: string;
  description: string | null;
  /** Whole minutes, 1 or more; null when it varies or isn't set (ToolServiceSchema). */
  durationMinutes: number | null;
  /** Never negative (ToolServiceSchema); null when there is no single price. */
  price: Money | null;
  /** Words about the price, such as "from $40"; null when there are none. */
  priceNote: string | null;
  /** How it can be booked by phone (10.3 `mode`; QUESTIONS.md Q22). */
  booking: ServiceBooking;
}

/** Who a read of the facts is for: a call's CallContext, or a text chat's organization (21). */
export interface OrgContext {
  orgId: OrgId;
}

/** What `findPassages` looks for (21.1). */
export interface FindPassagesInput {
  /** The question, in the asker's own words. */
  query: string;
  /**
   * True: by keyword alone, with no embedding call, so it costs nothing beyond the database (21.1 "Instant").
   * False: as searchKnowledge does, by keyword and vector.
   */
  keywordOnly: boolean;
  /** At most this many `knowledgeTokens` in all, trimmed as searchKnowledge trims (QUESTIONS.md Q151). */
  maxTokens: number;
}

/** A passage `findPassages` returns. */
export interface FoundPassage {
  chunkId: ChunkId;
  kind: 'document' | 'faq' | 'service';
  documentId: DocumentId | null;
  /** The document's title, a FAQ's question or a service's name; null when there is none. */
  title: string | null;
  text: string;
}

/**
 * The organization's facts and knowledge base (W1-KNOW; 20.5 "the KnowledgeService"). It serves four
 * tools for W1-TOOLS, warms the search index for the runner, and gives other domains the hours and
 * services they need. Every method runs in the organization's transaction and reads only its rows
 * (12): another organization's hours, services and documents don't exist for it.
 */
export interface KnowledgeService {
  /**
   * getOrgHours (10.3; IN-2): the time zone, today's date and the time now at the organization (by
   * the service's clock), the weekly hours, whether it is open now, and the closures that end today
   * or later, nearest first (QUESTIONS.md Q22). It is open now from an interval's `opens` up to, not
   * including, its `closes`, and never on a local day a closure covers, that day's 00:00 entry
   * included, while the day before the closure keeps its own hours up to 24:00 (OrgOpeningInterval,
   * OrgClosure; QUESTIONS.md Q153). On a day the clocks change it follows OrgOpeningInterval's rule
   * for a repeated or skipped time, as mayCall does. An organization with no hours gets an empty `weekly` and
   * `open_now: false`. Refuses nothing. Called by W1-TOOLS; outbound, W1-TOOLS first requires
   * `confirm_subject` (`outboundNeedsIdentity`; QUESTIONS.md Q21).
   */
  getOrgHours(tx: OrgTransaction, ctx: OrgContext, input: ToolNoInput): Promise<GetOrgHoursOutput>;

  /**
   * getServices (10.3; IN-2): every service the organization offers, in its own order, with its
   * `booking`; empty when there are none. Refuses nothing. Called by W1-TOOLS; outbound, W1-TOOLS
   * first requires `confirm_subject` (`outboundNeedsIdentity`; QUESTIONS.md Q21).
   */
  getServices(tx: OrgTransaction, ctx: OrgContext, input: ToolNoInput): Promise<GetServicesOutput>;

  /**
   * searchKnowledge (10.3; 7.6): searches the organization's documents, FAQs and services with the
   * active index, falling back to Postgres within the search's timeout, and by keyword alone while
   * embeddings are being switched (20.5 W1-KNOW). Returns the best passages first, at most
   * SEARCH_KNOWLEDGE_MAX_TOKENS tokens in all, each passage counted on its own by `knowledgeTokens` and
   * the counts summed, as SearchKnowledgeOutputSchema checks, and none when nothing matches. Passages
   * that fit the cap together come back whole. A result over the cap is trimmed (7.6 "trimmed to 380
   * tokens"; QUESTIONS.md Q151): whole passages, best first, while they fit; then the first passage
   * that doesn't fit, cut after its last whole word that fits, with no marker; then nothing, not even a
   * passage that would fit in what is left. A best match longer than the cap is cut the same way, never
   * dropped. Refuses with `unavailable` when neither the index nor Postgres answered in time, so the
   * agent offers to take a message. Called by W1-TOOLS; outbound, W1-TOOLS first requires
   * `confirm_subject` (`outboundNeedsIdentity`; QUESTIONS.md Q21).
   */
  searchKnowledge(tx: OrgTransaction, ctx: CallContext, input: SearchKnowledgeInput): Promise<SearchKnowledgeOutput>;

  /**
   * The passages a text chat answers from (21.1), best first: searchKnowledge's search with the
   * passages' titles, a budget of the caller's, and the choice to search by keyword alone. None when
   * nothing matches. Refuses with `unavailable` as searchKnowledge does. Called by W2-CHAT.
   */
  findPassages(tx: OrgTransaction, input: FindPassagesInput): Promise<FoundPassage[]>;

  /**
   * noteUnansweredQuestion (10.3): keeps the question, with the call it was asked on (`ctx.callId`),
   * for the organization to add the answer. Refuses nothing. Called by W1-TOOLS.
   */
  noteUnansweredQuestion(
    tx: OrgTransaction,
    ctx: CallContext,
    input: NoteUnansweredQuestionInput,
  ): Promise<ToolOkOutput>;

  /**
   * 7.6 "Cold spaces": asks the active index to warm the organization's space, so the call's first
   * search doesn't pay for a cold read. Best effort: it does nothing when the organization has no
   * documents (FAQs and services don't count; QUESTIONS.md Q152) or the index can't warm
   * (`SearchIndex.can.warm`), and a failed warm-up is swallowed, because it only slows the first
   * search. Refuses nothing and never throws a VendorError. Called by W1-RUN when a call starts.
   */
  warm(tx: OrgTransaction): Promise<void>;

  /**
   * The organization's time zone, weekly hours and closures, in process. Refuses nothing. Called by
   * W2-DIAL for mayCall's window (`MayCallOrg.openingHours`; 11.2 step 5), by TaskService for the same
   * input, and by W1-SETUP's hours check.
   */
  openingHours(tx: OrgTransaction): Promise<OrgOpeningHours>;

  /**
   * One service: by its ID, or by its name, ignoring case and surrounding spaces, when exactly one
   * service has that name. Null otherwise: unknown, another organization's, or a name two services
   * share. Refuses nothing. Called by AppointmentService (W1-APPT) to resolve findOpenings' and
   * bookAppointment's `service` and to read a service's `booking` (10.3).
   */
  findService(tx: OrgTransaction, ref: string): Promise<OfferedService | null>;
}
