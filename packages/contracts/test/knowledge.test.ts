// FakeKnowledgeService against its own contract suite (W1-KNOW; 10.3; 7.6; QUESTIONS.md Q22), and the
// fake's own behaviour and test controls: trimming by the contract's count (`knowledgeTokens`), keyword
// search, seeding checks, warm-ups and failures, and its default clock, which stands still.

import { describe, expect, it } from '@devresponse/voice-testing';
import type { CallContext, OrgId } from '../src/common.ts';
import { KNOWLEDGE_SEARCH, SEARCH_KNOWLEDGE_MAX_TOKENS } from '../src/constants.ts';
import { DomainError } from '../src/domains/errors.ts';
import { FakeKnowledgeService } from '../src/fakes/knowledge.ts';
import { fakeOrgTransaction } from '../src/fakes/org-transaction.ts';
import { type KnowledgeServiceDriver, knowledgeServiceContract } from '../src/suites/knowledge.ts';
import {
  GetOrgHoursOutputSchema,
  knowledgeTokens,
  SearchKnowledgeOutputSchema,
  type ToolPassage,
} from '../src/tools.ts';

/** A clock a test sets by hand. */
class ManualClock {
  #ms = Date.parse('2026-12-04T15:00:00Z');
  readonly now = (): Date => new Date(this.#ms);

  set(at: Date): void {
    this.#ms = at.getTime();
  }
}

knowledgeServiceContract('FakeKnowledgeService', {
  create: () => {
    const clock = new ManualClock();
    const knowledge = new FakeKnowledgeService({ now: clock.now });
    const driver: KnowledgeServiceDriver = {
      inTransaction: (orgId, work) => work(fakeOrgTransaction(orgId)),
      setNow: async (at) => clock.set(at),
      setHours: async (orgId, hours) => knowledge.setHours(orgId, hours),
      addServices: async (orgId, services) => services.map((service) => knowledge.addService(orgId, service)),
      seedSearch: async (orgId, query, passages) => knowledge.setSearchAnswer(orgId, query, passages),
      unansweredQuestions: async (orgId) => knowledge.unansweredQuestions(orgId),
      failNextSearch: async (orgId) => knowledge.failNextSearch(orgId),
      warmedOrgs: async () => knowledge.warmed,
      setIndexCanWarm: async (can) => knowledge.setIndexCanWarm(can),
      failNextWarm: async () => knowledge.failNextWarm(),
    };
    return { subject: knowledge, driver };
  },
});

// The fake's own behaviour and test controls ------------------------------------------------------------

const ORG = 'org_a';
/** A code point outside the Basic Multilingual Plane: one code point, two UTF-16 code units. */
const CAR = '\u{1F697}';

function call(orgId: OrgId = ORG): CallContext {
  return {
    orgId,
    agentId: 'agt_1',
    callId: 'call_1',
    direction: 'inbound',
    taskId: null,
    phone: '+15145550101',
    keypad: true,
  };
}

async function search(knowledge: FakeKnowledgeService, query: string, orgId: OrgId = ORG): Promise<ToolPassage[]> {
  const output = await knowledge.searchKnowledge(fakeOrgTransaction(orgId), call(orgId), { query });
  return SearchKnowledgeOutputSchema.parse(output).passages;
}

describe('FakeKnowledgeService', () => {
  it('trims to the cap by knowledgeTokens: whole passages while they fit, then the next cut after its last whole word that fits, then nothing (7.6)', async () => {
    const knowledge = new FakeKnowledgeService();
    const sentence = 'Free parking is behind the building.';
    const passage = (label: string, sentences: number): ToolPassage => ({
      text: [label, ...Array.from({ length: sentences }, () => sentence)].join(' '),
      kind: 'faq',
      document_id: null,
    });
    // About 233 tokens each: the first fits whole, the second only in part.
    const seeded = [passage('First.', 25), passage('Second.', 25), passage('Third.', 25)];
    knowledge.setSearchAnswer(ORG, 'parking', seeded);
    const passages = await search(knowledge, 'parking');
    const tokens = passages.map((found) => knowledgeTokens(found.text));
    expect(passages.map((found) => found.text.split(' ')[0])).toEqual(['First.', 'Second.']);
    expect(passages[0]).toEqual(seeded[0]);
    expect(seeded[1]?.text.startsWith(passages[1]?.text ?? '-')).toBe(true);
    const total = tokens.reduce((sum, count) => sum + count, 0);
    expect(total).toBeLessThanOrEqual(SEARCH_KNOWLEDGE_MAX_TOKENS);
    // Cut after the last whole word that fits: one more word would pass the cap.
    const rest = seeded[1]?.text.slice(passages[1]?.text.length ?? 0) ?? '';
    expect(rest).toMatch(/^\s/);
    const nextWord = rest.match(/^\s*\S+/)?.[0] ?? '';
    const longer = (passages[1]?.text ?? '') + nextWord;
    expect((tokens[0] ?? 0) + knowledgeTokens(longer)).toBeGreaterThan(SEARCH_KNOWLEDGE_MAX_TOKENS);
  });

  it('cuts a best passage whose first word alone passes the cap within that word, between code points, and drops such a passage after the best (7.6)', async () => {
    const knowledge = new FakeKnowledgeService();
    const giant: ToolPassage = { text: CAR.repeat(2000), kind: 'document', document_id: 'doc_1' };
    knowledge.setSearchAnswer(ORG, 'cars', [giant]);
    const [cut] = await search(knowledge, 'cars');
    const codePoints = Array.from(cut?.text ?? '');
    expect(codePoints).toHaveLength(4 * SEARCH_KNOWLEDGE_MAX_TOKENS);
    expect(codePoints.every((codePoint) => codePoint === CAR)).toBe(true);
    expect(knowledgeTokens(cut?.text ?? '')).toBe(SEARCH_KNOWLEDGE_MAX_TOKENS);

    const first: ToolPassage = { text: 'Parking is free.', kind: 'faq', document_id: null };
    knowledge.setSearchAnswer(ORG, 'parking', [first, giant]);
    expect(await search(knowledge, 'parking')).toEqual([first]);
  });

  it(`keeps the index's top ${KNOWLEDGE_SEARCH.TOP_K} passages (7.6 "Search")`, async () => {
    const knowledge = new FakeKnowledgeService();
    const seeded = Array.from(
      { length: 10 },
      (_, index): ToolPassage => ({ text: `Answer ${index + 1}.`, kind: 'faq', document_id: null }),
    );
    knowledge.setSearchAnswer(ORG, 'question', seeded);
    expect(await search(knowledge, 'question')).toEqual(seeded.slice(0, KNOWLEDGE_SEARCH.TOP_K));
  });

  it('matches a seeded query ignoring case and runs of spaces, before any keyword match', async () => {
    const knowledge = new FakeKnowledgeService();
    const answer: ToolPassage = { text: 'Seeded answer about parking.', kind: 'faq', document_id: null };
    knowledge.addFaq(ORG, { question: 'Where is the parking?', answer: 'Behind the building.' });
    knowledge.setSearchAnswer(ORG, 'Where is the   PARKING?', [answer]);
    expect(await search(knowledge, 'where is the parking?')).toEqual([answer]);
  });

  it('ranks the corpus and the services by the query keywords each holds, ties in seeding order', async () => {
    const knowledge = new FakeKnowledgeService();
    knowledge.addFaq(ORG, { question: 'Is there parking?', answer: 'Yes, free parking behind the building.' });
    knowledge.addPassage(ORG, {
      text: 'On Saturday, parking is free all day.',
      kind: 'document',
      document_id: 'doc_1',
    });
    knowledge.addService(ORG, {
      name: 'Valet parking',
      description: null,
      durationMinutes: null,
      price: { amountMinor: 1500, currency: 'CAD' },
      priceNote: 'per visit',
      booking: 'none',
    });
    knowledge.addPassage(ORG, { text: 'We repair bicycles.', kind: 'document', document_id: 'doc_2' });
    expect(await search(knowledge, 'Parking on Saturday?')).toEqual([
      { text: 'On Saturday, parking is free all day.', kind: 'document', document_id: 'doc_1' },
      { text: 'Is there parking?\nYes, free parking behind the building.', kind: 'faq', document_id: null },
      { text: 'Valet parking. per visit', kind: 'service', document_id: null },
    ]);
    expect(await search(knowledge, 'What are your')).toEqual([]);
    expect(await search(knowledge, 'Parking on Saturday?', 'org_b')).toEqual([]);
  });

  it('refuses searches with unavailable as many times as asked, in that organization only (7.6 "Failover")', async () => {
    const knowledge = new FakeKnowledgeService();
    knowledge.failNextSearch(ORG);
    knowledge.failNextSearch(ORG);
    const refusal = (orgId: OrgId) =>
      search(knowledge, 'parking', orgId).then(
        () => null,
        (error: unknown) => (error instanceof DomainError ? error.code : error),
      );
    expect(await refusal('org_b')).toBeNull();
    expect(await refusal(ORG)).toBe('unavailable');
    expect(await refusal(ORG)).toBe('unavailable');
    expect(await refusal(ORG)).toBeNull();
  });

  it('gives an organization with nothing seeded the default time zone and no hours', async () => {
    const knowledge = new FakeKnowledgeService({ now: () => new Date('2026-12-04T15:07:00Z') });
    const hours = GetOrgHoursOutputSchema.parse(await knowledge.getOrgHours(fakeOrgTransaction(ORG), call(), {}));
    expect(hours).toEqual({
      time_zone: 'UTC',
      today: '2026-12-04',
      today_weekday: 'fri',
      now: '15:07',
      open_now: false,
      weekly: [],
      closures: [],
    });
    const tokyo = new FakeKnowledgeService({ defaultTimeZone: 'Asia/Tokyo' });
    expect((await tokyo.openingHours(fakeOrgTransaction(ORG))).timeZone).toBe('Asia/Tokyo');
  });

  it('runs by default on a clock stopped at 2026-01-01T00:00:00Z, a Thursday, so every run reads the same time (README "Fakes")', async () => {
    const knowledge = new FakeKnowledgeService();
    const tx = fakeOrgTransaction(ORG);
    expect(GetOrgHoursOutputSchema.parse(await knowledge.getOrgHours(tx, call(), {}))).toMatchObject({
      time_zone: 'UTC',
      today: '2026-01-01',
      today_weekday: 'thu',
      now: '00:00',
    });
    await knowledge.noteUnansweredQuestion(tx, call(), { question: 'Do you sell gift cards?' });
    await knowledge.noteUnansweredQuestion(tx, call(), { question: 'Can I bring my dog?' });
    expect(knowledge.unansweredQuestions(ORG).map((noted) => noted.at.toISOString())).toEqual([
      '2026-01-01T00:00:00.000Z',
      '2026-01-01T00:00:00.000Z',
    ]);
  });

  it('lists the weekly hours Monday first, then by opening time', async () => {
    const knowledge = new FakeKnowledgeService();
    knowledge.setHours(ORG, {
      timeZone: 'America/Toronto',
      weekly: [
        { day: 'sun', opens: '10:00', closes: '14:00' },
        { day: 'mon', opens: '13:00', closes: '17:00' },
        { day: 'mon', opens: '09:00', closes: '12:00' },
      ],
      closures: [],
    });
    expect((await knowledge.openingHours(fakeOrgTransaction(ORG))).weekly).toEqual([
      { day: 'mon', opens: '09:00', closes: '12:00' },
      { day: 'mon', opens: '13:00', closes: '17:00' },
      { day: 'sun', opens: '10:00', closes: '14:00' },
    ]);
  });

  it('checks what is seeded with the tool schemas and refuses what they refuse, storing nothing', async () => {
    const knowledge = new FakeKnowledgeService();
    const hours = { timeZone: 'America/Toronto', weekly: [], closures: [] };
    for (const timeZone of ['Mars/Olympus', 'EST', 'Etc/GMT+5', 'america/toronto']) {
      expect(() => knowledge.setHours(ORG, { ...hours, timeZone })).toThrow();
    }
    expect(() =>
      knowledge.setHours(ORG, { ...hours, weekly: [{ day: 'mon', opens: '17:00', closes: '09:00' }] }),
    ).toThrow();
    expect(() =>
      knowledge.setHours(ORG, { ...hours, closures: [{ startDate: '2026-12-26', endDate: '2026-12-24', note: null }] }),
    ).toThrow();
    const service = {
      name: 'Refund',
      description: null,
      durationMinutes: null,
      price: null,
      priceNote: null,
      booking: 'none' as const,
    };
    for (const price of [
      { amountMinor: -100, currency: 'CAD' },
      { amountMinor: 40.5, currency: 'CAD' },
      { amountMinor: 4000, currency: 'cad' },
    ]) {
      expect(() => knowledge.addService(ORG, { ...service, price })).toThrow();
    }
    expect(() => knowledge.addService(ORG, { ...service, durationMinutes: 0 })).toThrow();
    expect(() => knowledge.addPassage(ORG, { text: 'A page.', kind: 'document', document_id: null })).toThrow();
    expect(() => knowledge.addPassage(ORG, { text: 'An FAQ.', kind: 'faq', document_id: 'doc_1' })).toThrow();
    expect(() =>
      knowledge.setSearchAnswer(ORG, 'parking', [{ text: 'Valet.', kind: 'service', document_id: 'doc_1' }]),
    ).toThrow();
    expect(await knowledge.getServices(fakeOrgTransaction(ORG), call(), {})).toEqual({ services: [] });
    expect(await search(knowledge, 'page faq valet parking')).toEqual([]);
  });

  it('gives a free service a price of zero minor units, as set', async () => {
    const knowledge = new FakeKnowledgeService();
    knowledge.addService(ORG, {
      name: 'Consultation',
      description: null,
      durationMinutes: 15,
      price: { amountMinor: 0, currency: 'CAD' },
      priceNote: 'free',
      booking: 'request',
    });
    const { services } = await knowledge.getServices(fakeOrgTransaction(ORG), call(), {});
    expect(services.map((service) => service.price)).toEqual([{ amount_minor: 0, currency: 'CAD' }]);
  });

  it('gives service IDs from a counter and finds a service by an ID with spaces around it', async () => {
    const knowledge = new FakeKnowledgeService();
    const service = {
      name: 'Haircut',
      description: null,
      durationMinutes: 45,
      price: null,
      priceNote: null,
      booking: 'book' as const,
    };
    const first = knowledge.addService(ORG, service);
    const second = knowledge.addService('org_b', { ...service, name: 'Shave' });
    expect([first.id, second.id]).toEqual(['svc_1', 'svc_2']);
    expect(await knowledge.findService(fakeOrgTransaction(ORG), ' svc_1 ')).toEqual(first);
  });

  it('warms only organizations with documents, not one with only an FAQ, while the index can, and swallows each failed warm-up (7.6 "Cold spaces"; QUESTIONS.md Q152)', async () => {
    const knowledge = new FakeKnowledgeService({ indexCanWarm: false });
    knowledge.addFaq('org_faq', { question: 'Is there parking?', answer: 'Yes.' });
    knowledge.addPassage(ORG, { text: 'A page.', kind: 'document', document_id: 'doc_1' });
    await knowledge.warm(fakeOrgTransaction(ORG));
    knowledge.setIndexCanWarm(true);
    knowledge.failNextWarm();
    knowledge.failNextWarm();
    await knowledge.warm(fakeOrgTransaction(ORG));
    await knowledge.warm(fakeOrgTransaction('org_faq'));
    await knowledge.warm(fakeOrgTransaction('org_none'));
    await knowledge.warm(fakeOrgTransaction(ORG));
    expect(knowledge.warmed).toEqual([]);
    await knowledge.warm(fakeOrgTransaction(ORG));
    expect(knowledge.warmed).toEqual([ORG]);
  });

  it('keeps each unanswered question with its call and the time by its clock (10.3 noteUnansweredQuestion)', async () => {
    const knowledge = new FakeKnowledgeService({ now: () => new Date('2026-12-04T15:07:00Z') });
    await knowledge.noteUnansweredQuestion(fakeOrgTransaction(ORG), call(), { question: 'Do you sell gift cards?' });
    expect(knowledge.unansweredQuestions(ORG)).toEqual([
      { question: 'Do you sell gift cards?', callId: 'call_1', at: new Date('2026-12-04T15:07:00Z') },
    ]);
  });

  it('throws a TypeError for a call context of another organization than the transaction (QUESTIONS.md Q24)', async () => {
    const knowledge = new FakeKnowledgeService();
    const tx = fakeOrgTransaction('org_b');
    await expect(knowledge.getOrgHours(tx, call(ORG), {})).rejects.toThrow(TypeError);
    await expect(knowledge.noteUnansweredQuestion(tx, call(ORG), { question: 'Why?' })).rejects.toThrow(TypeError);
    expect(knowledge.unansweredQuestions('org_b')).toEqual([]);
  });
});
