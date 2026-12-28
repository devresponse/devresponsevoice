// The instant answers (design 21.1 level 1): written from the organization's hours, services and
// passages found by keyword, with no model and no embedding call. Better no answer than a wrong one: a
// passage is used only when it has at least half of the question's words (QUESTIONS.md Q4).

import type {
  ChatAnsweredBy,
  ChatLanguage,
  ChatSource,
  FoundPassage,
  GetOrgHoursOutput,
  ToolService,
  Weekday,
} from '@devresponse/voice-contracts';
import { WORDS } from './texts.ts';
import { coverage, meaningfulWords, plain } from './words.ts';

export interface Answer {
  text: string;
  answeredBy: ChatAnsweredBy;
  sources: ChatSource[];
}

/** What an answer may be written from. */
export interface Facts {
  hours: GetOrgHoursOutput;
  services: readonly ToolService[];
  passages: readonly FoundPassage[];
}

const DAYS: readonly Weekday[] = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
const LOCALES: Readonly<Record<ChatLanguage, string>> = { en: 'en-CA', fr: 'fr-CA' };

/** The share of a question's words a passage must have. */
export const MIN_COVERAGE = 0.5;
/** Services listed at most, and passages quoted at most. */
const MAX_SERVICES = 12;
const MAX_PASSAGES = 2;
/** Closures further away than this many are left out. */
const MAX_CLOSURES = 3;

const GREETING =
  /^(?:hi|hello|hey|good (?:morning|afternoon|evening)|bonjour|bonsoir|salut|allo)(?: (?:there|a tous|tout le monde))?[\s!.,?]*$/;
const THANKS =
  /^(?:ok |okay |great |super |parfait )?(?:thanks|thank you|thx|merci)(?: (?:a lot|so much|very much|beaucoup|bien))?[\s!.]*$/;

const HOURS =
  /\b(?:(?:opening|business|office|store|working) hours|hours|horaires?|heures (?:d'ouverture|de fermeture|d'affaires)|vos heures|quelles heures|quelle heure)\b/;
const NOT_HOURS = /\b(?:how many hours|hours? (?:long|does)|per hour|combien d'heures|\d+ (?:hours|heures))\b/;
const OPEN =
  /\b(?:open|opens|opened|close|closes|closed|closing|ouverts?|ouvertes?|ouvrez|ouvre|fermes?|fermee?s?|fermez)\b/;
const WHEN =
  /\b(?:you|when|what time|today|tonight|tomorrow|now|until|late|early|weekends?|holidays?|(?:mon|tues|wednes|thurs|fri|satur|sun)days?|vous|quand|jusqu'a|aujourd'hui|demain|maintenant|ce soir|tard|fin de semaine|feries?|lundis?|mardis?|mercredis?|jeudis?|vendredis?|samedis?|dimanches?)\b/;

/** Words that ask for the list of services rather than about one. */
const GENERIC = new Set(
  'service services price prices pricing priced rate rates fee fees cost costs offer offers offered offering provide list available menu much tarif tarifs prix prestation prestations cout coutent coute offrez offerts offertes proposez liste disponibles disponible'.split(
    ' ',
  ),
);

export function asksForHours(question: string): boolean {
  const text = plain(question);
  if (NOT_HOURS.test(text)) return false;
  if (HOURS.test(text)) return true;
  // "Are you open on Sunday?", never "how do I open an account?": opening something is a longer question.
  return OPEN.test(text) && WHEN.test(text) && meaningfulWords(question).length <= 4;
}

export function asksForServices(question: string): boolean {
  const words = meaningfulWords(question);
  return words.length > 0 && words.every((word) => GENERIC.has(word));
}

/** An answer to a greeting or thanks, which needs neither facts nor a model; null for anything else. */
export function courtesy(question: string, language: ChatLanguage): Answer | null {
  const text = plain(question).trim();
  const words = WORDS[language];
  if (GREETING.test(text)) return { text: words.hello, answeredBy: 'instant', sources: [] };
  if (THANKS.test(text)) return { text: words.welcome, answeredBy: 'instant', sources: [] };
  return null;
}

function time(value: string, language: ChatLanguage): string {
  if (value === '24:00') return WORDS[language].midnight;
  const [hour = 0, minute = 0] = value.split(':').map(Number);
  if (language === 'fr') return `${hour} h${minute === 0 ? '' : ` ${String(minute).padStart(2, '0')}`}`;
  const clock = `${hour % 12 === 0 ? 12 : hour % 12}${minute === 0 ? '' : `:${String(minute).padStart(2, '0')}`}`;
  return `${clock} ${hour < 12 ? 'a.m.' : 'p.m.'}`;
}

function date(value: string, language: ChatLanguage): string {
  return new Intl.DateTimeFormat(LOCALES[language], { dateStyle: 'long', timeZone: 'UTC' }).format(
    new Date(`${value}T00:00:00Z`),
  );
}

export function hoursText(hours: GetOrgHoursOutput, language: ChatLanguage): string {
  const words = WORDS[language];
  const lines = [hours.open_now ? words.openNow : words.closedNow, '', words.hours];
  for (const day of DAYS) {
    const open = hours.weekly.filter((one) => one.day === day).sort((a, b) => (a.opens < b.opens ? -1 : 1));
    const spans = open.map((one) => `${time(one.opens, language)} – ${time(one.closes, language)}`);
    lines.push(`• ${words.days[day]}: ${spans.length === 0 ? words.closed : spans.join(', ')}`);
  }
  if (hours.closures.length > 0) {
    lines.push('', words.closures);
    for (const closure of hours.closures.slice(0, MAX_CLOSURES)) {
      const days =
        closure.start_date === closure.end_date
          ? date(closure.start_date, language)
          : `${date(closure.start_date, language)} – ${date(closure.end_date, language)}`;
      lines.push(`• ${days}${closure.note === null ? '' : ` (${closure.note})`}`);
    }
  }
  return lines.join('\n');
}

function priceOf(service: ToolService, language: ChatLanguage): string | null {
  if (service.price === null) return service.price_note;
  const format = new Intl.NumberFormat(LOCALES[language], { style: 'currency', currency: service.price.currency });
  const digits = format.resolvedOptions().maximumFractionDigits ?? 2;
  const amount = format.format(service.price.amount_minor / 10 ** digits);
  return service.price_note === null ? amount : `${amount} (${service.price_note})`;
}

export function servicesText(services: readonly ToolService[], language: ChatLanguage): string {
  const words = WORDS[language];
  const lines = services.slice(0, MAX_SERVICES).map((service) => {
    const details = [
      priceOf(service, language),
      service.duration_minutes === null ? null : words.minutes(service.duration_minutes),
    ].filter((part) => part !== null);
    return `• ${service.name}${details.length === 0 ? '' : `: ${details.join(', ')}`}`;
  });
  if (services.length > MAX_SERVICES) lines.push('• …');
  return [words.services, ...lines].join('\n');
}

const sourceOf = (passage: FoundPassage): ChatSource => ({
  kind: passage.kind,
  title: passage.title === null ? null : passage.title.slice(0, 200),
});

function passageText(passage: FoundPassage, language: ChatLanguage): string {
  const text = passage.text.trim();
  if (passage.title === null) return text;
  // A FAQ's text starts with its question, which the visitor has just asked.
  if (passage.kind === 'faq') {
    const answer = text.startsWith(passage.title) ? text.slice(passage.title.length).trim() : text;
    return answer === '' ? text : answer;
  }
  return passage.kind === 'document' ? `${WORDS[language].from(passage.title)}\n${text}` : text;
}

/** The passages that are about the question, the closest first, then in the search's order. */
function fitting(question: string, passages: readonly FoundPassage[]): FoundPassage[] {
  const words = meaningfulWords(question);
  return passages
    .map((passage) => ({ passage, share: coverage(words, `${passage.title ?? ''} ${passage.text}`) }))
    .filter(({ share }) => share >= MIN_COVERAGE)
    .sort((a, b) => b.share - a.share)
    .map(({ passage }) => passage);
}

/** The best answer the facts give without a model. */
export function instantAnswer(question: string, language: ChatLanguage, facts: Facts): Answer {
  const { hours, services } = facts;
  if (asksForHours(question) && (hours.weekly.length > 0 || hours.closures.length > 0)) {
    return { text: hoursText(hours, language), answeredBy: 'instant', sources: [{ kind: 'hours', title: null }] };
  }
  if (services.length > 0 && asksForServices(question)) {
    return {
      text: servicesText(services, language),
      answeredBy: 'instant',
      sources: [{ kind: 'service', title: null }],
    };
  }
  const found = fitting(question, facts.passages);
  const best = found[0];
  if (best === undefined) return { text: WORDS[language].nothing, answeredBy: 'none', sources: [] };
  // A FAQ or a service answers by itself; a document's passage is a piece, so the next one may help.
  const used =
    best.kind === 'document' ? found.filter((one) => one.kind === 'document').slice(0, MAX_PASSAGES) : [best];
  return {
    text: used.map((passage) => passageText(passage, language)).join('\n\n'),
    answeredBy: 'instant',
    sources: distinct(used.map(sourceOf)),
  };
}

function distinct(sources: ChatSource[]): ChatSource[] {
  return sources.filter(
    (one, index) => sources.findIndex((other) => other.kind === one.kind && other.title === one.title) === index,
  );
}

/** The share of a passage's words, or of a shorter answer's, that the two have in common. */
const MIN_SHARED = 0.4;

/**
 * The passages an AI answer was likely written from: those whose words it has. The model isn't asked,
 * because it can name a source it didn't use, and answers may be in another language than a passage,
 * which then isn't named.
 */
export function sourcesOf(answer: string, passages: readonly FoundPassage[]): ChatSource[] {
  const answerWords = meaningfulWords(answer);
  const used = passages.filter((passage) => {
    const words = meaningfulWords(passage.text);
    if (words.length === 0 || answerWords.length < 2) return false;
    return words.length < answerWords.length
      ? coverage(words, answer) >= MIN_SHARED
      : coverage(answerWords, passage.text) >= MIN_SHARED;
  });
  return distinct(used.map(sourceOf)).slice(0, 3);
}
