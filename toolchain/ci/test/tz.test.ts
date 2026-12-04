import { describe, expect, it } from '@devresponse/voice-testing';
import { CANARY_SCRIPT, canaryOffset, TZ_CANARY, tzProblem } from '../src/tz.ts';

describe('time zone data', () => {
  it('is the pinned release on this runtime, so both runtimes agree on local times', () => {
    expect(tzProblem()).toBeNull();
  });

  it('checks the image with the same canary it checks here', () => {
    const printed: string[] = [];
    new Function('console', CANARY_SCRIPT)({ log: (value: string) => printed.push(value) });
    expect(printed).toEqual([canaryOffset()]);
    expect(TZ_CANARY.offset).toMatch(/^GMT[+-]\d\d:\d\d$/);
  });
});
