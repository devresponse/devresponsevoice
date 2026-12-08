// Not a test file by name, so neither runtime picks it up on its own. ../testing.test.ts runs it in
// a child process, once per case, and expects the child to pass or fail (expect.assertions).

import { expect, it } from '@devresponse/voice-testing';

export const ASSERTION_CASES = {
  exact: { passes: true },
  none: { passes: false },
  'callback-never-runs': { passes: false },
  'more-than-declared': { passes: false },
  'not-declared': { passes: true },
  'declared-in-the-test-before': { passes: true },
} as const;

export type AssertionCase = keyof typeof ASSERTION_CASES;

/** The environment variable that picks the case. */
export const ASSERTION_CASE_VARIABLE = 'VOICE_TESTING_ASSERTION_CASE';

const chosen = process.env[ASSERTION_CASE_VARIABLE];

function never(callback: () => void): void {
  void callback;
}

if (chosen === 'exact') {
  it('runs the two assertions it declares', async () => {
    expect.assertions(2);
    expect(1).toBe(1);
    await expect(Promise.resolve(2)).resolves.toBe(2);
  });
}

if (chosen === 'none') {
  it('declares two assertions and runs none', () => {
    expect.assertions(2);
  });
}

if (chosen === 'callback-never-runs') {
  it('declares one assertion, in a callback that never runs', () => {
    expect.assertions(1);
    never(() => expect(1).toBe(1));
  });
}

if (chosen === 'more-than-declared') {
  it('declares one assertion and runs two', () => {
    expect.assertions(1);
    expect(1).toBe(1);
    expect(2).toBe(2);
  });
}

if (chosen === 'not-declared') {
  it('declares nothing, so any number of assertions passes', () => {
    expect(1).toBe(1);
    expect(2).toBe(2);
  });
}

if (chosen === 'declared-in-the-test-before') {
  it('declares one assertion and runs it', () => {
    expect.assertions(1);
    expect(1).toBe(1);
  });
  it('is not held to the count the test before it declared', () => {
    expect(1).toBe(1);
    expect(2).toBe(2);
  });
}
