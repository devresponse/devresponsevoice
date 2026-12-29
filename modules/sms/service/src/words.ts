// The keywords a person texts to stop texts and to have them again (carrier rules; 11.3 "Opt-out";
// briefs QUESTIONS.md Q18). A reply that is only one of these words, in any case, with spaces around
// it ignored, counts; "stop calling me" or "STOP!" don't.

/** Opt-out words in English and French: each withdraws consent to texts, for every purpose. */
export const OPT_OUT_WORDS: ReadonlySet<string> = new Set([
  'STOP',
  'STOPALL',
  'UNSUBSCRIBE',
  'CANCEL',
  'END',
  'QUIT',
  'ARRET',
  'ARRÊT',
]);

/**
 * Words that take the number off this business number's STOP list (sms.opt_outs), as carriers do. They
 * give no consent back: consent is recorded through the consent service with its own wording rules.
 */
export const OPT_IN_WORDS: ReadonlySet<string> = new Set(['START', 'UNSTOP']);

function keyword(body: string): string {
  return body.normalize('NFC').trim().toUpperCase();
}

/** Whether a text is only an opt-out word (OPT_OUT_WORDS). */
export function isOptOut(body: string): boolean {
  return OPT_OUT_WORDS.has(keyword(body));
}

/** Whether a text is only an opt-in word (OPT_IN_WORDS). */
export function isOptIn(body: string): boolean {
  return OPT_IN_WORDS.has(keyword(body));
}

/** The keyword as stored in sms.opt_outs.keyword. */
export function keywordOf(body: string): string {
  return keyword(body);
}
