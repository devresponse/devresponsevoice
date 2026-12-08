// Job definitions and discovery (AGENTS.md rule 4): defineJob's checks and collectJobs. No database.

import { describe, expect, it } from '@devresponse/voice-testing';
import { z } from 'zod';
import {
  checkData,
  collectJobs,
  DEFAULT_JOB_RETRY,
  DEFAULT_JOB_TIMEOUT_SECONDS,
  defineJob,
  JOB_DATA_MAX_BYTES,
  orgIdOf,
} from '../src/definition.ts';

const Data = z.strictObject({ orgId: z.string() });
const run = async (): Promise<void> => undefined;

describe('defineJob', () => {
  it('fills in the defaults', () => {
    const job = defineJob({ name: 'billing.rate', data: Data, run });
    expect(job.retry).toEqual({ ...DEFAULT_JOB_RETRY });
    expect(job.timeoutSeconds).toBe(DEFAULT_JOB_TIMEOUT_SECONDS);
    expect(job.policy).toBe('standard');
    expect(job.concurrency).toBe(1);
    expect(job.schedules).toEqual([]);
  });

  it('refuses a malformed or reserved name', () => {
    for (const name of ['billing', 'Billing.rate', 'billing..rate', 'billing.rate.', '1x.y', `a.${'b'.repeat(130)}`]) {
      expect(() => defineJob({ name, data: Data, run })).toThrow(TypeError);
    }
    expect(() => defineJob({ name: 'jobs.dead', data: Data, run })).toThrow(/belongs to packages\/jobs/);
  });

  it('refuses bad numbers, policies and schedules', () => {
    expect(() => defineJob({ name: 'a.b', data: Data, run, retry: { limit: -1 } })).toThrow(RangeError);
    expect(() => defineJob({ name: 'a.b', data: Data, run, timeoutSeconds: 0 })).toThrow(RangeError);
    expect(() => defineJob({ name: 'a.b', data: Data, run, concurrency: 1.5 })).toThrow(RangeError);
    expect(() => defineJob({ name: 'a.b', data: Data, run, policy: 'whenever' as unknown as 'standard' })).toThrow(
      TypeError,
    );
    expect(() => defineJob({ name: 'a.b', data: Data, run, schedules: [{ cron: ' ', data: { orgId: 'o' } }] })).toThrow(
      /cron/,
    );
    expect(() =>
      defineJob({
        name: 'a.b',
        data: Data,
        run,
        schedules: [
          { cron: '* * * * *', data: { orgId: 'o' } },
          { cron: '0 * * * *', data: { orgId: 'o' } },
        ],
      }),
    ).toThrow(/two schedules/);
    expect(() =>
      defineJob({ name: 'a.b', data: Data, run, schedules: [{ cron: '* * * * *', data: {} as { orgId: string } }] }),
    ).toThrow(/schema/);
  });
});

describe('checkData', () => {
  it('returns what the schema gives, and names the job but never the data when it refuses', () => {
    expect(checkData('a.b', Data, { orgId: 'org_1' })).toEqual({ orgId: 'org_1' });
    let message = '';
    try {
      checkData('a.b', Data, { orgId: 'org_1', phone: '+15550000000' });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain('a.b');
    expect(message).not.toContain('+1555');
  });

  it(`refuses data over ${JOB_DATA_MAX_BYTES} bytes, and data that isn't an object`, () => {
    const Loose = z.object({ ids: z.array(z.string()) });
    expect(() => checkData('a.b', Loose, { ids: Array.from({ length: 300 }, (_, i) => `id_${i}`) })).toThrow(
      /IDs only/,
    );
    expect(() => checkData('a.b', z.string(), 'org_1')).toThrow(/object/);
  });
});

describe('orgIdOf', () => {
  it("reads the data's orgId", () => {
    expect(orgIdOf({ orgId: 'org_1' })).toBe('org_1');
    expect(orgIdOf({ orgId: '' })).toBeNull();
    expect(orgIdOf({})).toBeNull();
    expect(orgIdOf(null)).toBeNull();
  });
});

describe('collectJobs', () => {
  const a = defineJob({ name: 'a.one', data: Data, run });
  const b = defineJob({ name: 'b.one', data: Data, run });

  it("gathers every package's jobs", () => {
    expect(
      collectJobs([
        { package: '@devresponse/voice-a', jobs: [a] },
        { package: '@devresponse/voice-b', jobs: [b] },
      ]).map((job) => job.name),
    ).toEqual(['a.one', 'b.one']);
  });

  it('refuses an export that is not an array of definitions, naming the package', () => {
    expect(() => collectJobs([{ package: '@devresponse/voice-a', jobs: a }])).toThrow(/voice-a/);
    expect(() => collectJobs([{ package: '@devresponse/voice-a', jobs: [{ name: 'a.one', run }] }])).toThrow(
      /defineJob/,
    );
  });

  it('refuses a name defined twice, naming both packages', () => {
    expect(() =>
      collectJobs([
        { package: '@devresponse/voice-a', jobs: [a] },
        { package: '@devresponse/voice-b', jobs: [a] },
      ]),
    ).toThrow(/voice-a and @devresponse\/voice-b/);
  });
});
