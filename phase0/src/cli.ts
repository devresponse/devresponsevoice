// `bun phase0/src/cli.ts <check> [--options]`, or the same with `node` (Node 24).
// Runs one check: reads the environment, records all traffic into phase0/runs/<time>-<check>/, prints
// one line per finding and exits 1 when any finding failed, 2 when the command or the environment is
// wrong, and 130 when the operator stopped it (after hanging up and putting the trunk back).
//
// Two redactions: the recording and result.json get the full one (secrets, phone numbers, account
// identifiers); the terminal gets secrets only, because the operator has to copy real SIDs, numbers
// and addresses from it, and nothing printed there is saved.

import { realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CHECKS } from './checks/index.ts';
import { type Check, CLEANUP_LIMIT_MS, createContext, Interrupts } from './context.ts';
import { EnvError, readRawEnv, requireEnv, SECRET_NAMES } from './env.ts';
import { FixtureWriter } from './fixture.ts';
import { startRecorder } from './recorder.ts';
import { Redactor } from './redact.ts';
import { Report } from './report.ts';

const PACKAGE_DIR = join(dirname(fileURLToPath(import.meta.url)), '..');

/** The exit code of a run the operator stopped: 128 plus SIGINT's number, as shells report it. */
export const INTERRUPTED = 130;

export interface CliOptions {
  /** The shell's variables. Default: `process.env`. */
  shell?: Record<string, string | undefined>;
  /** The file of variables. Default: phase0/.env.local. */
  envFile?: string;
  /** Where run folders are made. Default: phase0/runs. */
  runsDir?: string;
  /** The checks a command can name. Default: every check. */
  checks?: readonly Check[];
  /** Replace the terminal in tests. */
  out?: (line: string) => void;
  err?: (line: string) => void;
  /** How long one cleanup may take after an interrupt. */
  cleanupMs?: number;
  /** Ends the process after an interrupt. Default: `process.exit`. */
  exit?: (code: number) => void;
}

function help(checks: readonly Check[]): string {
  const width = Math.max('record'.length, ...checks.map((check) => check.name.length));
  return [
    'Usage: bun phase0/src/cli.ts <command> [--options]',
    '',
    `  ${'record'.padEnd(width)}  Records every webhook until you press Ctrl+C; places no call`,
    ...checks.map(
      (check) => `  ${check.name.padEnd(width)}  ${check.proves}${check.places_call ? ' (places a call)' : ''}`,
    ),
    '',
    'Ctrl+C stops a check: it hangs up its calls and puts the trunk back before it exits.',
    'Setup and what to do on the phone for each check: phase0/README.md',
  ].join('\n');
}

function runDir(runsDir: string, name: string): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  return join(runsDir, `${stamp}-${name}`);
}

const NUMBER_NAMES = ['P0_TWILIO_NUMBER', 'P0_CALLEE_NUMBER', 'P0_SECOND_NUMBER', 'P0_VERIFIED_CALLER_ID'] as const;
const IDENTIFIER_NAMES = ['P0_TRUNK_DOMAIN', 'P0_TRUNK_USERNAME'] as const;

/** The redactor for everything a run writes to disk. */
export function redactorFor(raw: Readonly<Record<string, string>>): Redactor {
  const secrets: Record<string, string> = {};
  for (const name of SECRET_NAMES) {
    const value = raw[name];
    if (value !== undefined) secrets[name] = value;
  }
  const identifiers: Record<string, string> = {};
  for (const name of IDENTIFIER_NAMES) {
    const value = raw[name];
    if (value !== undefined) identifiers[name] = value;
  }
  return new Redactor({
    secrets,
    // The run's own numbers are known, so they are caught in any spelling, bare digits included.
    phoneNumbers: NUMBER_NAMES.flatMap((name) => (raw[name] === undefined ? [] : [raw[name]])),
    identifiers,
    ...(raw.P0_PUBLIC_URL === undefined ? {} : { publicOrigin: raw.P0_PUBLIC_URL }),
    keepTranscripts: raw.P0_KEEP_TRANSCRIPTS === '1',
  });
}

async function record(raw: Record<string, string>, runsDir: string, out: (line: string) => void): Promise<number> {
  const origin = requireEnv(raw, ['P0_PUBLIC_URL']).P0_PUBLIC_URL;
  const dir = runDir(runsDir, 'record');
  const redactor = redactorFor(raw);
  const terminal = redactor.secretsOnly();
  const writer = new FixtureWriter(dir, redactor);
  const recorder = await startRecorder({
    port: Number(raw.P0_PORT ?? 8787),
    publicOrigin: origin,
    writer,
    ...(raw.OPENAI_WEBHOOK_SECRET === undefined ? {} : { openaiWebhookSecret: raw.OPENAI_WEBHOOK_SECRET }),
    ...(raw.TWILIO_AUTH_TOKEN === undefined ? {} : { twilioAuthToken: raw.TWILIO_AUTH_TOKEN }),
    log: (line) => out(terminal.text(line)),
  });
  out(`Recording on port ${recorder.port} into ${dir}. Press Ctrl+C to stop.`);
  await new Promise<void>((resolve) => {
    process.once('SIGINT', () => resolve());
    process.once('SIGTERM', () => resolve());
  });
  await recorder.close();
  return 0;
}

export interface RunningCheck {
  /** The exit code, once the check has ended by itself or an interrupt has been dealt with. */
  done: Promise<number>;
  /**
   * What the SIGINT and SIGTERM handlers call. Runs every cleanup the check registered (once, however
   * often it is called), adds a FAIL finding, saves the report and resolves with INTERRUPTED.
   */
  interrupt(signal: string): Promise<number>;
}

export interface CheckRun {
  check: Check;
  raw: Record<string, string>;
  args: readonly string[];
  /** The run's folder. */
  dir: string;
  out: (line: string) => void;
  cleanupMs?: number;
}

/** Starts one check. Throws EnvError, before anything is written, when a variable it needs is wrong. */
export function startCheck(run: CheckRun): RunningCheck {
  const { check, raw, dir } = run;
  requireEnv(raw, check.needs);
  const redactor = redactorFor(raw);
  const terminal = redactor.secretsOnly();
  const print = (line: string): void => run.out(terminal.text(line));
  const writer = new FixtureWriter(dir, redactor);
  const report = new Report(check.name, check.row, print);
  const interrupts = new Interrupts();
  const ctx = createContext({
    raw,
    needs: check.needs,
    args: run.args,
    writer,
    redactor,
    report,
    say: print,
    interrupts,
  });
  const save = (): void => {
    report.save(dir, (text) => redactor.text(text));
    print(`Recording and result: ${dir}`);
  };

  let interrupted: Promise<number> | null = null;
  const interrupt = (signal: string): Promise<number> => {
    if (interrupted !== null) {
      print(`${signal} again: still cleaning up, please wait.`);
      return interrupted;
    }
    interrupted = (async () => {
      const limitMs = run.cleanupMs ?? CLEANUP_LIMIT_MS;
      const steps = interrupts.pending;
      print('');
      print(
        `${signal}: stopping. ${steps === 0 ? 'Nothing to clean up.' : `Cleaning up first (${steps} step(s), at most ${Math.round(limitMs / 1000)} s each): do not press Ctrl+C again.`}`,
      );
      for (const problem of await interrupts.run(limitMs))
        report.fail(
          'Cleanup after the interrupt',
          `${problem}. Check by hand that no call is up and the trunk is as it was`,
        );
      report.fail(
        'interrupted',
        `${check.name} was stopped by ${signal} before it finished; ${steps} cleanup step(s) ran. Its other findings are incomplete`,
      );
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        ctx.close().catch(() => {}),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, limitMs);
        }),
      ]);
      clearTimeout(timer);
      save();
      return INTERRUPTED;
    })();
    return interrupted;
  };

  const done = (async (): Promise<number> => {
    run.out(`${check.name}: ${check.row}`);
    if (check.operator !== '') run.out(`You: ${check.operator}`);
    try {
      await check.run(ctx);
    } catch (error) {
      // After an interrupt the check's waits fail because the recorder was closed under them.
      if (interrupted === null)
        report.fail(check.name, `stopped by an error: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (interrupted !== null) return interrupted;
    await ctx.close().catch(() => {});
    if (interrupted !== null) return interrupted;
    if (report.findings.length === 0) report.fail(check.name, 'ended without a finding');
    save();
    return report.failed ? 1 : 0;
  })();
  return { done, interrupt };
}

export async function main(argv: readonly string[], options: CliOptions = {}): Promise<number> {
  const out = options.out ?? ((line: string) => console.log(line));
  const err = options.err ?? ((line: string) => console.error(line));
  const checks = options.checks ?? CHECKS;
  const runsDir = options.runsDir ?? join(PACKAGE_DIR, 'runs');
  const [command, ...args] = argv;
  if (command === undefined || command === 'help' || command === '--help') {
    out(help(checks));
    return 0;
  }
  const check = checks.find((candidate) => candidate.name === command);
  if (check === undefined && command !== 'record') {
    err(`Unknown command "${command}".\n\n${help(checks)}`);
    return 2;
  }
  const raw = readRawEnv(options.envFile ?? join(PACKAGE_DIR, '.env.local'), options.shell ?? process.env);
  try {
    if (check === undefined) return await record(raw, runsDir, out);
    const running = startCheck({
      check,
      raw,
      args,
      dir: runDir(runsDir, check.name),
      out,
      ...(options.cleanupMs === undefined ? {} : { cleanupMs: options.cleanupMs }),
    });
    const exit = options.exit ?? ((code: number) => process.exit(code));
    // The check may be stuck in a wait that never ends, so the process is ended from here.
    const onSignal = (signal: string): void => {
      void running.interrupt(signal).then(exit);
    };
    process.on('SIGINT', onSignal);
    process.on('SIGTERM', onSignal);
    try {
      return await running.done;
    } finally {
      process.off('SIGINT', onSignal);
      process.off('SIGTERM', onSignal);
    }
  } catch (error) {
    // The message names each variable and its rule, never a value.
    if (!(error instanceof EnvError)) throw error;
    err(error.message);
    return 2;
  }
}

/** Whether this file is the script being run, and not a module a test imported. */
function isEntryPoint(): boolean {
  const script = process.argv[1];
  if (script === undefined) return false;
  try {
    return realpathSync(script) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error: unknown) => {
      console.error(error);
      process.exit(2);
    },
  );
}
