import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from '@devresponse/voice-testing';

const order: string[] = [];

describe('@devresponse/voice-testing', () => {
  beforeAll(() => {
    order.push('beforeAll');
  });
  beforeEach(async () => {
    await Promise.resolve();
    order.push('beforeEach');
  });
  afterEach(() => {
    order.push('afterEach');
  });
  afterAll(() => {
    expect(order).toEqual([
      'beforeAll',
      'beforeEach',
      'afterEach',
      'beforeEach',
      'afterEach',
      'beforeEach',
      'afterEach',
    ]);
  });

  it('runs hooks around each test', () => {
    expect(order.slice(0, 2)).toEqual(['beforeAll', 'beforeEach']);
  });

  it('supports async tests and promise matchers', async () => {
    await expect(Promise.resolve(3)).resolves.toBe(3);
    await expect(Promise.reject(new Error('boom'))).rejects.toThrow('boom');
  });

  it('supports the shared matchers', () => {
    expect({ a: 1, b: [1, 2] }).toEqual({ a: 1, b: [1, 2] });
    expect({ a: 1, b: { c: 'x' } }).toMatchObject({ b: { c: 'x' } });
    expect([1, 2, 3]).toContain(2);
    expect([{ id: 1 }]).toContainEqual({ id: 1 });
    expect('hello').toHaveLength(5);
    expect({ a: { b: 2 } }).toHaveProperty('a.b', 2);
    expect('voice').toMatch(/oic/);
    expect(5).toBeGreaterThan(4);
    expect(0.1 + 0.2).toBeCloseTo(0.3);
    expect(undefined).toBeUndefined();
    expect(null).toBeNull();
    expect(new Date(0)).toBeInstanceOf(Date);
    expect(1).not.toBe(2);
    expect(() => {
      throw new TypeError('bad input');
    }).toThrow(TypeError);
  });
});
