// The command line, run in this process with a made-up environment and made-up checks: what it
// prints, what it saves, its exit codes, and what happens when the operator stops a run. No vendor is
// called and no signal is sent.

import { existsSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from '@devresponse/voice-testing';
import { CHECKS } from '../src/checks/index.ts';
import { INTERRUPTED, main, startCheck } from '../src/cli.ts';
import type { Check, CheckContext } from '../src/context.ts';
import { TRAFFIC_FILE } from '../src/fixture.ts';
import type { Finding } from '../src/report.ts';

// Made up for the tests: none of these is a credential, an account or a subscriber's number.
const TRUNK_SID = 'TK0123456789abcdef0123456789abcdef';
const CALL_SID = 'CA89abcdef0123456789abcdef01234567';
const AUTH_TOKEN = 'cli-test-auth-token-not-real-0001';
const NUMBER = '+14155550123';
const PASSWORD = 'Tr"unk\\Passw0rd12';
const DOMAIN = 'phase0-ab12cd34.pstn.twilio.com';
const SHELL = {
  P0_TRUNK_SID: TRUNK_SID,
  TWILIO_AUTH_TOKEN: AUTH_TOKEN,
  P0_TWILIO_NUMBER: NUMBER,
  P0_TRUNK_PASSWORD: PASSWORD,
  P0_TRUNK_DOMAIN: DOMAIN,
};

function check(name: string, run: (ctx: CheckContext) => Promise<void>, needs: Check['needs'] = []): Check {
  return { name, row: `row of ${name}`, proves: `what ${name} proves`, operator: '', needs, places_call: false, run };
}

interface Run {
  code: number;
  out: string[];
  err: string[];
  runsDir: string;
  /** The folder of the one run, when one was made. */
  dir(): string;
  result(): { check: string; findings: Finding[] };
}

function sandbox(): { runsDir: string; envFile: string } {
  const root = mkdtempSync(join(tmpdir(), 'phase0-cli-'));
  // A file that does not exist, so the developer's own phase0/.env.local is never read.
  return { runsDir: join(root, 'runs'), envFile: join(root, 'absent.env') };
}

async function cli(
  argv: readonly string[],
  shell: Record<string, string> = {},
  checks?: readonly Check[],
): Promise<Run> {
  const { runsDir, envFile } = sandbox();
  const out: string[] = [];
  const err: string[] = [];
  const code = await main(argv, {
    shell,
    envFile,
    runsDir,
    ...(checks === undefined ? {} : { checks }),
    out: (line) => out.push(line),
    err: (line) => err.push(line),
  });
  const dir = (): string => join(runsDir, readdirSync(runsDir)[0] ?? 'no-run');
  return {
    code,
    out,
    err,
    runsDir,
    dir,
    result: () => JSON.parse(readFileSync(join(dir(), 'result.json'), 'utf8')),
  };
}

describe('the command line', () => {
  it('lists every check in its help, and says which place a call', async () => {
    for (const argv of [[], ['help'], ['--help']]) {
      const run = await cli(argv);
      expect(run.code).toBe(0);
      const help = run.out.join('\n');
      for (const one of CHECKS) {
        const line = help.split('\n').find((candidate) => candidate.trimStart().startsWith(`${one.name} `));
        expect(line).toContain(one.proves);
        expect(line?.endsWith('(places a call)')).toBe(one.places_call);
      }
      expect(help).toContain('  record ');
      expect(existsSync(run.runsDir)).toBe(false);
    }
    expect(CHECKS.length).toBe(15);
  });

  it('exits 2 for an unknown command, shows the help, and makes no run folder', async () => {
    const run = await cli(['no-such-check'], SHELL);
    expect(run.code).toBe(2);
    expect(run.err.join('\n')).toContain('Unknown command "no-such-check"');
    expect(run.err.join('\n')).toContain('doctor');
    expect(run.out).toEqual([]);
    expect(existsSync(run.runsDir)).toBe(false);
  });

  it('exits 2 and names a missing or malformed variable without its value, before anything is written', async () => {
    const run = await cli(['webhook-by-api'], { OPENAI_PROJECT_ID: 'wrong-shape-value-ZZZ' });
    expect(run.code).toBe(2);
    const said = run.err.join('\n');
    expect(said).toContain('OPENAI_API_KEY: not set');
    expect(said).toContain('OPENAI_PROJECT_ID: must be an OpenAI project ID');
    expect(said).not.toContain('wrong-shape-value-ZZZ');
    expect(run.out.join('\n')).not.toContain('wrong-shape-value-ZZZ');
    expect(existsSync(run.runsDir)).toBe(false);
  });

  it('prints real identifiers for the operator to copy, and saves stand-ins', async () => {
    const probe = check(
      'probe',
      async (ctx) => {
        // What twilio-setup, out-a and a failed trunk restore print.
        ctx.say(`P0_TRUNK_SID=${ctx.env.P0_TRUNK_SID}`);
        ctx.say(`attestation --call-sid=${CALL_SID}`);
        ctx.say(`    sip:${NUMBER}@${DOMAIN} (priority 1, weight 1)`);
        ctx.say(`the vendor echoed ${AUTH_TOKEN}`);
        ctx.report.measured('trunk leg', `Twilio's trunk leg ${CALL_SID} on ${ctx.env.P0_TRUNK_SID}, from ${NUMBER}`);
        ctx.report.fail('token', `the vendor echoed ${AUTH_TOKEN}`);
        ctx.report.note('password', `vendor said ${JSON.stringify({ password: PASSWORD })}`);
        ctx.writer.note(`trunk ${ctx.env.P0_TRUNK_SID}, number ${NUMBER}, digits ${NUMBER.slice(2)}`);
      },
      ['P0_TRUNK_SID', 'TWILIO_AUTH_TOKEN', 'P0_TWILIO_NUMBER'],
    );
    const run = await cli(['probe'], SHELL, [probe]);
    // A FAIL finding gives exit code 1.
    expect(run.code).toBe(1);
    const terminal = run.out.join('\n');
    expect(terminal).toContain(`P0_TRUNK_SID=${TRUNK_SID}`);
    expect(terminal).toContain(`attestation --call-sid=${CALL_SID}`);
    expect(terminal).toContain(`sip:${NUMBER}@${DOMAIN}`);
    expect(terminal).toContain(`MEASURED trunk leg: Twilio's trunk leg ${CALL_SID} on ${TRUNK_SID}, from ${NUMBER}`);
    // Secrets are the one thing the terminal never shows.
    expect(terminal).not.toContain(AUTH_TOKEN);
    expect(terminal).not.toContain('Passw0rd12');
    expect(terminal).toContain(`Recording and result: ${run.dir()}`);

    const saved = readFileSync(join(run.dir(), 'result.json'), 'utf8');
    for (const real of [TRUNK_SID, CALL_SID, NUMBER, NUMBER.slice(1), AUTH_TOKEN, 'Passw0rd12'])
      expect(saved.includes(real)).toBe(false);
    const findings = run.result().findings;
    expect(findings.map((f) => f.verdict)).toEqual(['MEASURED', 'FAIL', 'NOTE']);
    // Stand-ins of the same shapes, so the result still reads as what it is.
    expect(findings[0]?.detail).toMatch(/trunk leg CA[0-9a-f]{32} on TK[0-9a-f]{32}, from \+1415555\d+$/);
    const traffic = readFileSync(join(run.dir(), TRAFFIC_FILE), 'utf8');
    for (const real of [TRUNK_SID, NUMBER, NUMBER.slice(2)]) expect(traffic.includes(real)).toBe(false);
  });

  it('reports a check that throws or finds nothing as a failure', async () => {
    const thrown = await cli(['broken'], {}, [
      check('broken', async () => {
        throw new Error('it broke');
      }),
    ]);
    expect(thrown.code).toBe(1);
    expect(thrown.result().findings).toEqual([
      { verdict: 'FAIL', item: 'broken', detail: 'stopped by an error: it broke' },
    ]);
    const silent = await cli(['silent'], {}, [check('silent', async () => {})]);
    expect(silent.code).toBe(1);
    expect(silent.result().findings[0]?.detail).toBe('ended without a finding');
    const fine = await cli(['fine'], {}, [check('fine', async (ctx) => ctx.report.pass('it', 'works'))]);
    expect(fine.code).toBe(0);
  });

  it('listens for SIGINT and SIGTERM only while a check runs', async () => {
    const before = [process.listenerCount('SIGINT'), process.listenerCount('SIGTERM')];
    let during: number[] = [];
    const run = await cli(['watch'], {}, [
      check('watch', async (ctx) => {
        // The handlers go on in the same turn that starts the check; look once that turn is over.
        await new Promise((resolve) => setTimeout(resolve, 1));
        during = [process.listenerCount('SIGINT'), process.listenerCount('SIGTERM')];
        ctx.report.pass('it', 'ran');
      }),
    ]);
    expect(run.code).toBe(0);
    expect(during).toEqual(before.map((count) => count + 1));
    expect([process.listenerCount('SIGINT'), process.listenerCount('SIGTERM')]).toEqual(before);
  });
});

describe('an interrupted run', () => {
  /** Starts a check that registers `cleanups` and then waits until `release` is called. */
  function hanging(cleanups: ReadonlyArray<() => Promise<void>>, cleanupMs = 1_000) {
    const { runsDir } = sandbox();
    const dir = join(runsDir, 'interrupted-run');
    const out: string[] = [];
    let release: () => void = () => {};
    let registered: () => void = () => {};
    const ready = new Promise<void>((resolve) => {
      registered = resolve;
    });
    const running = startCheck({
      check: check(
        'hangs',
        async (ctx) => {
          ctx.report.pass('before', 'this much was found');
          for (const cleanup of cleanups) ctx.onInterrupt(cleanup);
          registered();
          await new Promise<void>((resolve) => {
            release = resolve;
          });
        },
        ['P0_TRUNK_SID'],
      ),
      raw: { ...SHELL },
      args: [],
      dir,
      out: (line) => out.push(line),
      cleanupMs,
    });
    const result = (): Finding[] => JSON.parse(readFileSync(join(dir, 'result.json'), 'utf8')).findings;
    return { running, ready, out, dir, result, release: () => release() };
  }

  it('runs every cleanup once, the newest first, saves the report with a FAIL and gives 130', async () => {
    const ran: string[] = [];
    const h = hanging([
      async () => {
        ran.push('restore the trunk');
      },
      async () => {
        ran.push('hang up');
      },
    ]);
    await h.ready;
    // Ctrl+C, and an impatient second one while the first is being dealt with.
    const first = h.running.interrupt('SIGINT');
    const second = h.running.interrupt('SIGINT');
    expect(await first).toBe(INTERRUPTED);
    expect(await second).toBe(130);
    expect(ran).toEqual(['hang up', 'restore the trunk']);
    expect(h.result().map((f) => [f.verdict, f.item])).toEqual([
      ['PASS', 'before'],
      ['FAIL', 'interrupted'],
    ]);
    expect(h.result()[1]?.detail).toContain('2 cleanup step(s) ran');
    expect(h.out.join('\n')).toContain('SIGINT: stopping. Cleaning up first (2 step(s)');
    expect(h.out.join('\n')).toContain(`Recording and result: ${h.dir}`);
    // When the check's own code comes back afterwards, the run is still an interrupted one.
    h.release();
    expect(await h.running.done).toBe(130);
    expect(ran).toEqual(['hang up', 'restore the trunk']);
    expect(h.result().length).toBe(2);
  });

  it('gives a stuck or failing cleanup its time and no more, and still runs the others', async () => {
    const ran: string[] = [];
    const h = hanging(
      [
        async () => {
          ran.push('oldest');
        },
        () => new Promise<void>(() => {}),
        async () => {
          throw new Error(`Twilio said no to ${AUTH_TOKEN}`);
        },
      ],
      40,
    );
    await h.ready;
    const started = Date.now();
    expect(await h.running.interrupt('SIGTERM')).toBe(130);
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(ran).toEqual(['oldest']);
    const findings = h.result();
    expect(findings.map((f) => f.item)).toEqual([
      'before',
      'Cleanup after the interrupt',
      'Cleanup after the interrupt',
      'interrupted',
    ]);
    expect(findings[1]?.detail).toContain('Twilio said no');
    expect(findings[2]?.detail).toContain('a cleanup took longer than 40 ms');
    expect(JSON.stringify(findings)).not.toContain(AUTH_TOKEN);
    expect(h.out.join('\n')).not.toContain(AUTH_TOKEN);
    h.release();
  });

  it('also undoes what the check does while the cleanups are running, and after them', async () => {
    const ran: string[] = [];
    let late: (cleanup: () => Promise<void>) => void = () => {};
    const { runsDir } = sandbox();
    const running = startCheck({
      check: check('busy', async (ctx) => {
        late = (cleanup) => ctx.onInterrupt(cleanup);
        ctx.onInterrupt(async () => {
          ran.push('first call');
          // The check carries on meanwhile: it places its second call.
          late(async () => {
            ran.push('second call');
          });
        });
        await new Promise<void>(() => {});
      }),
      raw: {},
      args: [],
      dir: join(runsDir, 'busy'),
      out: () => {},
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(await running.interrupt('SIGINT')).toBe(130);
    expect(ran).toEqual(['first call', 'second call']);
    // And once the cleanups are over, anything registered is undone on the spot.
    late(async () => {
      ran.push('third call');
    });
    expect(ran).toEqual(['first call', 'second call', 'third call']);
  });

  it('leaves nothing to run when the check removed its registration', async () => {
    const ran: string[] = [];
    let release: () => void = () => {};
    const { runsDir } = sandbox();
    const running = startCheck({
      check: check('tidy', async (ctx) => {
        const forget = ctx.onInterrupt(async () => {
          ran.push('cleanup');
        });
        forget();
        ctx.report.pass('it', 'cleaned up itself');
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      }),
      raw: {},
      args: [],
      dir: join(runsDir, 'tidy'),
      out: () => {},
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(await running.interrupt('SIGINT')).toBe(130);
    expect(ran).toEqual([]);
    release();
  });
});
