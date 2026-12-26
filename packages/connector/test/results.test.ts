import { describe, expect, it } from '@devresponse/voice-testing';
import { fit, skipInto } from '../src/results.ts';

const LIMIT = 2_000;
const turns = Array.from({ length: 200 }, (_, seq) => ({ seq, text: `Line ${seq} of the call.` }));

describe('fitting an answer', () => {
  it('leaves a short one alone', () => {
    expect(fit({ a: 1 }, LIMIT)).toEqual({ data: { a: 1 }, shortened: [] });
    expect(fit(null, LIMIT)).toEqual({ data: null, shortened: [] });
  });

  it('cuts the longest list, keeps the rest and says how much is here', () => {
    const call = { id: 'call_1', summary: 'Short.', turns };
    const { data, shortened } = fit(call, LIMIT);
    const cut = data as typeof call;
    expect(JSON.stringify(data).length).toBeLessThanOrEqual(LIMIT);
    expect(cut).toMatchObject({ id: 'call_1', summary: 'Short.' });
    expect(cut.turns[0]).toEqual(turns[0]);
    expect(shortened).toEqual([{ at: '/turns', from: 0, shown: cut.turns.length, total: 200 }]);
    // The answer it was given is not changed.
    expect(call.turns).toHaveLength(200);
  });

  it('cuts a long text, alone or inside a record', () => {
    const alone = fit('a'.repeat(5_000), LIMIT);
    expect((alone.data as string).length).toBeLessThanOrEqual(LIMIT);
    expect(alone.shortened[0]).toMatchObject({ at: '', total: 5_000 });
    const inside = fit({ items: [{ id: 1, body: 'b'.repeat(5_000) }] }, LIMIT);
    expect(inside.shortened[0]).toMatchObject({ at: '/items/0/body', total: 5_000 });
  });

  it('reads on from where it stopped until nothing is left', () => {
    const seen: number[] = [];
    let from = 0;
    for (let round = 0; round < 50 && from < turns.length; round += 1) {
      const rest = skipInto({ id: 'call_1', turns }, from);
      expect(rest).toMatchObject({ at: '/turns', total: 200 });
      const { data } = fit(rest.data, LIMIT);
      const part = (data as { turns: typeof turns }).turns;
      seen.push(...part.map((turn) => turn.seq));
      from += part.length;
    }
    expect(seen).toEqual(turns.map((turn) => turn.seq));
  });

  it('skips nothing in an answer with no list or long text', () => {
    expect(skipInto({ a: 1 }, 5)).toEqual({ data: { a: 1 }, at: null, total: 0 });
  });
});
