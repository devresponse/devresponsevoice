// Not a test file by name, so neither runtime picks it up on its own. ../hook-order.test.ts runs it
// in a child process with HOOK_FAILURE_VARIABLE set: the first top-level beforeAll fails, so the
// second must not run, nor the test, while afterAll still does, as on Bun.

import { afterAll, beforeAll, it } from '@devresponse/voice-testing';

/** The environment variable that makes the fixture register its hooks. */
export const HOOK_FAILURE_VARIABLE = 'VOICE_TESTING_HOOK_FAILURE';

// Built rather than written out, so a runtime that prints the failing line's neighbours can't print
// a mark that never ran.
const mark = (step: string): string => ['voice-testing', step, 'ran'].join(':');

/** What the fixture prints for each step that runs. */
export const HOOK_FAILURE_MARKS = {
  second: mark('second-hook'),
  test: mark('test'),
  after: mark('after-all'),
} as const;

if (process.env[HOOK_FAILURE_VARIABLE] === '1') {
  beforeAll(() => {
    throw new Error('the first hook fails');
  });

  beforeAll(() => {
    console.log(HOOK_FAILURE_MARKS.second);
  });

  afterAll(() => {
    console.log(HOOK_FAILURE_MARKS.after);
  });

  it('runs only when every hook before it passed', () => {
    console.log(HOOK_FAILURE_MARKS.test);
  });
}
