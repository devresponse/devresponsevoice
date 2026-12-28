// The words that matter in a question, for the instant answers (instant.ts) and for the sources of an
// AI answer: without accents, case, and the little words of English and French.

const LITTLE = new Set(
  `a about all also am an and any are as at be been but by can could did do does for from had has have hello hey hi how i if in
  into is it its just know like me my need no not of on or our out please so some tell than thank thanks that the their
  them then there these they this to up us want was we were what when where which who why will with would yes you your
  ai as au aux avec avez avoir bonjour ca ce ces cela cette combien comme comment dans de des dire du elle elles en est
  et etes etre eux faire fait faites il ils je la le les leur leurs lui ma mais merci mes moi mon ne nos notre nous on
  ou par pas peut peux plait plus pour pouvez pouvons puis qu que quel quelle quelles quels qui quoi sa savoir se ses
  si son sont sur ta te tes toi ton tu un une vos votre voudrais voulez vous y`
    .split(/\s+/)
    .filter((word) => word !== ''),
);

/** Text in lower case without accents, for matching only. */
export function plain(text: string): string {
  return text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/[’`]/g, "'");
}

/** The words of a text that carry meaning, each once, in order. */
export function meaningfulWords(text: string): string[] {
  const words = plain(text)
    .split(/[^\p{L}\p{N}]+/u)
    .filter((word) => (word.length > 1 || /\p{N}/u.test(word)) && !LITTLE.has(word));
  return [...new Set(words)];
}

/** Whether two words are likely forms of one: equal, or alike but for their ending (park, parking). */
function alike(a: string, b: string): boolean {
  if (a === b) return true;
  const short = Math.min(a.length, b.length);
  if (short < 4) return Math.abs(a.length - b.length) === 1 && (`${a}s` === b || `${b}s` === a);
  let shared = 0;
  while (shared < short && a[shared] === b[shared]) shared += 1;
  return shared >= Math.max(4, short - 2);
}

/** The share of `words` the text has some form of, from 0 to 1; 0 for no words. */
export function coverage(words: readonly string[], text: string): number {
  if (words.length === 0) return 0;
  const has = meaningfulWords(text);
  return words.filter((word) => has.some((other) => alike(word, other))).length / words.length;
}
