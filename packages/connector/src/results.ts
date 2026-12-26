// Fitting an answer into what Claude takes from one tool call (design 10.11). Claude's apps cut a long
// tool result off, wherever that falls, so the connector shortens it first and says exactly what it left
// out and how to read on.

/** The most characters of one answer. Claude's apps take about 25,000 tokens; this stays well under. */
export const MAX_ANSWER_CHARACTERS = 40_000;

export interface Shortened {
  /** Where, as a JSON pointer into the step's `data`. */
  at: string;
  /** How much of it is here, from which position, and how much there is. Items for a list, characters for a text. */
  from: number;
  shown: number;
  total: number;
}

type Place = { parent: Record<string, unknown> | unknown[]; key: string | number; pointer: string; size: number };

/** The largest list or long text inside a value. */
function largest(root: unknown): Place | null {
  let best: Place | null = null;
  const visit = (value: unknown, parent: Place['parent'], key: string | number, pointer: string): void => {
    const isLong = Array.isArray(value) ? value.length > 1 : typeof value === 'string' && value.length > 500;
    if (isLong) {
      const size = JSON.stringify(value).length;
      // An inner list wins over the list around it only when it holds most of it.
      if (best === null || size > best.size || (pointer.startsWith(`${best.pointer}/`) && size > best.size * 0.6)) {
        best = { parent, key, pointer, size };
      }
    }
    if (typeof value !== 'object' || value === null) return;
    for (const [name, one] of Object.entries(value)) {
      visit(one, value as Place['parent'], Array.isArray(value) ? Number(name) : name, `${pointer}/${name}`);
    }
  };
  const holder = { data: root };
  visit(root, holder, 'data', '');
  return best;
}

/** The value without the first `skip` items or characters of its largest part, for reading on. */
export function skipInto(data: unknown, skip: number): { data: unknown; at: string | null; total: number } {
  const holder = { data: structuredClone(data) };
  const place = largest(holder.data);
  if (place === null) return { data, at: null, total: 0 };
  const parent = place.pointer === '' ? holder : (place.parent as Record<string | number, unknown>);
  const value = (parent as Record<string | number, unknown>)[place.key] as string | unknown[];
  (parent as Record<string | number, unknown>)[place.key] = value.slice(skip);
  return { data: holder.data, at: place.pointer, total: value.length };
}

/** Shortens `data` until its JSON has at most `limit` characters. */
export function fit(data: unknown, limit: number): { data: unknown; shortened: Shortened[] } {
  if (JSON.stringify(data ?? null).length <= limit) return { data, shortened: [] };
  const holder: { data: unknown } = { data: structuredClone(data) };
  const shortened = new Map<string, Shortened>();
  for (let round = 0; round < 50; round += 1) {
    const over = JSON.stringify(holder.data).length - limit;
    if (over <= 0) break;
    const place = largest(holder.data);
    if (place === null) break;
    const parent = (place.pointer === '' ? holder : place.parent) as Record<string | number, unknown>;
    const value = parent[place.key] as string | unknown[];
    const share = Math.max(0, 1 - (over + 200) / place.size);
    const keep = Math.max(Array.isArray(value) ? 1 : 200, Math.min(value.length - 1, Math.floor(value.length * share)));
    parent[place.key] = value.slice(0, keep);
    const total = shortened.get(place.pointer)?.total ?? value.length;
    shortened.set(place.pointer, { at: place.pointer, from: 0, shown: keep, total });
  }
  // A list that was cut after something inside it was: the inner note may point at nothing.
  const kept = [...shortened.values()].filter((one) => {
    let value: unknown = holder.data;
    for (const key of one.at.split('/').slice(1)) value = (value as Record<string, unknown> | undefined)?.[key];
    return value !== undefined;
  });
  return { data: holder.data, shortened: kept };
}
