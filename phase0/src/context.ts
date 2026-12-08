// What every check gets: its environment, the recording, the vendors' clients, the recorder behind
// the tunnel, and a way to ask the operator something.

import { createInterface } from 'node:readline/promises';
import { type Env, type EnvName, requireEnv } from './env.ts';
import type { FixtureWriter } from './fixture.ts';
import { LiveApi } from './openai-live.ts';
import { type Recorder, startRecorder } from './recorder.ts';
import type { Redactor } from './redact.ts';
import type { Report } from './report.ts';
import { TwilioApi } from './twilio.ts';

export interface Check {
  /** The command: `bun phase0/src/cli.ts <name>`. */
  name: string;
  /** The row of design section 19 it answers, shortened. */
  row: string;
  /** One line for the README and `help`: what it proves. */
  proves: string;
  /** What the operator does while it runs; empty when nothing. */
  operator: string;
  /** The variables it reads, checked before it starts. */
  needs: readonly EnvName[];
  /** Whether it places a real phone call (and so costs money). */
  places_call: boolean;
  run(ctx: CheckContext): Promise<void>;
}

export interface CheckContext {
  env: Env;
  args: readonly string[];
  writer: FixtureWriter;
  redactor: Redactor;
  report: Report;
  live: LiveApi;
  twilio: TwilioApi;
  /** Starts the recorder on first use; the same one after that. */
  recorder(): Promise<Recorder>;
  /**
   * Prints a question and waits for Enter. The answer goes nowhere by itself: a check must not put
   * what was typed into a finding or a `say` line, because the redactor cannot know it (a phone
   * number typed without its plus, say). Compare it, and report the outcome in words.
   */
  ask(question: string): Promise<string>;
  /** A line for the operator. It goes to the terminal only, with secrets removed and nothing else. */
  say(line: string): void;
  sleep(ms: number): Promise<void>;
  /**
   * Registers what must be undone if the operator stops the run (Ctrl+C): hang a call up, put the
   * trunk back. Returns a function that removes the registration once the check has cleaned up itself.
   */
  onInterrupt(cleanup: () => Promise<void>): () => void;
}

/** How long one cleanup may take after an interrupt before the next one runs. */
export const CLEANUP_LIMIT_MS = 15_000;

/** The cleanups registered through `CheckContext.onInterrupt`. */
export class Interrupts {
  readonly #cleanups: Array<() => Promise<void>> = [];
  #ran: Promise<string[]> | null = null;
  #finished = false;

  add(cleanup: () => Promise<void>): () => void {
    if (this.#finished) {
      // The run is already being stopped and the cleanups are over, but the check is still going and
      // has just placed a call or changed the trunk: undo that at once, there is no later.
      void cleanup().catch(() => {});
      return () => {};
    }
    this.#cleanups.push(cleanup);
    return () => {
      const at = this.#cleanups.indexOf(cleanup);
      if (at !== -1) this.#cleanups.splice(at, 1);
    };
  }

  get pending(): number {
    return this.#cleanups.length;
  }

  /**
   * Runs every registered cleanup once, the newest first, each for at most `limitMs`; one that the
   * check registers meanwhile is run too. Never rejects: it resolves with one line per cleanup that
   * failed or ran out of time. A second call gives the first call's result and runs nothing again.
   */
  run(limitMs: number = CLEANUP_LIMIT_MS): Promise<string[]> {
    this.#ran ??= (async () => {
      const problems: string[] = [];
      for (let cleanup = this.#cleanups.pop(); cleanup !== undefined; cleanup = this.#cleanups.pop()) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            cleanup(),
            new Promise<never>((_, reject) => {
              timer = setTimeout(() => reject(new Error(`a cleanup took longer than ${limitMs} ms`)), limitMs);
            }),
          ]);
        } catch (error) {
          problems.push(error instanceof Error ? error.message : String(error));
        } finally {
          clearTimeout(timer);
        }
      }
      this.#finished = true;
      return problems;
    })();
    return this.#ran;
  }
}

export interface ContextInput {
  raw: Record<string, string>;
  needs: readonly EnvName[];
  args: readonly string[];
  writer: FixtureWriter;
  redactor: Redactor;
  report: Report;
  /** Replaces the terminal in tests. */
  ask?: (question: string) => Promise<string>;
  say?: (line: string) => void;
  /** The registry the CLI runs on SIGINT and SIGTERM; one of its own when absent. */
  interrupts?: Interrupts;
}

export function createContext(input: ContextInput): CheckContext & { close(): Promise<void> } {
  // Only the variables the check names are validated; reading another one is a bug in the check.
  const env = requireEnv(input.raw, input.needs) as Env;
  const say = input.say ?? ((line: string) => console.log(line));
  const interrupts = input.interrupts ?? new Interrupts();
  let recorder: Promise<Recorder> | null = null;
  let terminal: ReturnType<typeof createInterface> | null = null;
  const ask =
    input.ask ??
    ((question: string) => {
      if (terminal === null) {
        terminal = createInterface({ input: process.stdin, output: process.stdout });
        // While a question is open, readline takes Ctrl+C for itself and only pauses. Pass it on, so
        // that the CLI's handler cleans up and ends the run.
        terminal.on('SIGINT', () => process.kill(process.pid, 'SIGINT'));
      }
      return terminal.question(`${question} `);
    });
  return {
    env,
    args: input.args,
    writer: input.writer,
    redactor: input.redactor,
    report: input.report,
    live: new LiveApi(input.writer, env.OPENAI_API_KEY ?? ''),
    twilio: new TwilioApi(
      input.writer,
      env.TWILIO_ACCOUNT_SID ?? '',
      env.TWILIO_API_KEY_SID ?? '',
      env.TWILIO_API_KEY_SECRET ?? '',
    ),
    recorder() {
      if (env.P0_PUBLIC_URL === undefined)
        throw new Error('A check that uses the recorder must list P0_PUBLIC_URL in `needs`');
      recorder ??= startRecorder({
        port: Number(input.raw.P0_PORT ?? 8787),
        publicOrigin: env.P0_PUBLIC_URL,
        writer: input.writer,
        ...(input.raw.OPENAI_WEBHOOK_SECRET === undefined
          ? {}
          : { openaiWebhookSecret: input.raw.OPENAI_WEBHOOK_SECRET }),
        ...(input.raw.TWILIO_AUTH_TOKEN === undefined ? {} : { twilioAuthToken: input.raw.TWILIO_AUTH_TOKEN }),
        log: (line) => say(`  [recorder] ${line}`),
      });
      return recorder;
    },
    ask,
    say,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    onInterrupt: (cleanup) => interrupts.add(cleanup),
    async close() {
      terminal?.close();
      if (recorder !== null) await (await recorder).close();
    },
  };
}

/** `--name` or `--name=value` among a check's arguments. */
export function flag(args: readonly string[], name: string): string | undefined {
  for (const arg of args) {
    if (arg === `--${name}`) return '';
    if (arg.startsWith(`--${name}=`)) return arg.slice(name.length + 3);
  }
  return undefined;
}
