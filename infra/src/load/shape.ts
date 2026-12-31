// How a data load spreads its records over organizations: pure arithmetic, so the same options always
// give the same records, and a stopped load continues exactly where it was (load.ts).
//
// Real use is uneven, so the load is too. Of every 10,000 organizations, 1 is very busy, 99 are large,
// 1,900 are medium and 8,000 small. With 50 inbox records per organization on average, a very busy one
// has about 48,000, a large one 770, a medium one 116 and a small one 19.

/** Inbox records of 8 conversations in a row: 8 on average, as uneven as real conversations. */
export const CONVERSATION_SIZES = [2, 3, 4, 5, 8, 10, 13, 19] as const;
const RECORDS_PER_EIGHT = CONVERSATION_SIZES.reduce((sum, size) => sum + size, 0);

/** Organizations one batch (one transaction) writes. */
export const BATCH_ORGS = 500;

const CYCLE = 10_000;
/** How much of the conversations organization `n` (from 1) gets, against the others. */
export function weightOf(n: number): number {
  const place = (n - 1) % CYCLE;
  if (place === 0) return 62_500;
  if (place % 100 === 0) return 1_000;
  return place % 100 < 20 ? 150 : 25;
}

/** The weight of the first 0, 1, … CYCLE organizations together. */
const PREFIX: readonly number[] = (() => {
  const sums = [0];
  for (let n = 1; n <= CYCLE; n += 1) sums.push((sums[n - 1] as number) + weightOf(n));
  return sums;
})();

function weightUpTo(n: number): bigint {
  const whole = Math.floor(n / CYCLE);
  return BigInt(whole) * BigInt(PREFIX[CYCLE] as number) + BigInt(PREFIX[n % CYCLE] as number);
}

export interface LoadSize {
  orgs: number;
  /** Inbox records, each with its own text or chat message. A multiple of 64. */
  items: number;
}

/** The size a load really has: the records rounded to whole groups of 8 conversations. */
export function loadSize(orgs: number, items: number): LoadSize {
  if (!Number.isInteger(orgs) || orgs < 1 || orgs > 10_000_000) {
    throw new RangeError('--orgs is a whole number from 1 to 10,000,000');
  }
  if (!Number.isInteger(items) || items < RECORDS_PER_EIGHT || items > 1_000_000_000) {
    throw new RangeError(`--items is a whole number from ${RECORDS_PER_EIGHT} to 1,000,000,000`);
  }
  return { orgs, items: Math.round(items / RECORDS_PER_EIGHT) * RECORDS_PER_EIGHT };
}

export const conversationsOf = (size: LoadSize): number => (size.items / RECORDS_PER_EIGHT) * CONVERSATION_SIZES.length;

/** The conversations of organizations 1 to `n` together; those of organization n start after `before(n - 1)`. */
export function conversationsUpTo(size: LoadSize, n: number): number {
  return Number((weightUpTo(n) * BigInt(conversationsOf(size))) / weightUpTo(size.orgs));
}

export interface OrgShare {
  org: number;
  /** The conversations before this organization's first, in the whole load. */
  before: number;
  conversations: number;
}

/** The organizations of one batch, `first` to `last`, with their conversations. */
export function batchShares(size: LoadSize, first: number, last: number): OrgShare[] {
  const shares: OrgShare[] = [];
  let before = conversationsUpTo(size, first - 1);
  for (let org = first; org <= last; org += 1) {
    const upTo = conversationsUpTo(size, org);
    shares.push({ org, before, conversations: upTo - before });
    before = upTo;
  }
  return shares;
}

/** Bytes a loaded inbox record takes on disk with its message, its share of the rest and every index. */
export const BYTES_PER_ITEM = 2_300;
/** Bytes an organization takes with its agent, number and chat window. */
export const BYTES_PER_ORG = 2_600;

export const estimatedBytes = (size: LoadSize): number => size.items * BYTES_PER_ITEM + size.orgs * BYTES_PER_ORG;
