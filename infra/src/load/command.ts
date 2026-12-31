// `bun infra/src/cli.ts load <command>`: reads the options and runs one command of load.ts.

import { parseArgs } from 'node:util';
import {
  DEFAULT_DATABASE,
  DEFAULT_ITEMS,
  DEFAULT_ORGS,
  DEFAULT_SERVER,
  drop,
  type LoadContext,
  measure,
  plan,
  run,
  status,
} from './load.ts';

export const LOAD_USAGE = `usage: bun run load <plan|run|status|measure|drop> [options]

  --orgs <number>       organizations (${DEFAULT_ORGS.toLocaleString('en-US')})
  --items <number>      inbox records, each with its own message (${DEFAULT_ITEMS.toLocaleString('en-US')})
  --workers <number>    batches written at once (4)
  --database <name>     voice_load, or voice_load_<word>
  --copy-of <name>      start a new database as a copy of this one, such as voice, with nobody connected to it
  --server <address>    a superuser's address of the Postgres server; or LOAD_SERVER_URL
  --force               load although the disk looks too small
  --allow-remote        accept a server that is not this computer
`;

/** A whole number, which may be written 1_000_000 or 1,000,000. NaN for anything else. */
const whole = (text: string | undefined, otherwise: number): number =>
  text === undefined ? otherwise : /^[\d_,]+$/.test(text) ? Number(text.replace(/[_,]/g, '')) : Number.NaN;

export async function loadCommand(
  args: string[],
  environment: NodeJS.ProcessEnv,
  log: (line: string) => void,
): Promise<number> {
  const [command, ...rest] = args;
  let values: Record<string, string | boolean | undefined>;
  try {
    ({ values } = parseArgs({
      args: rest,
      options: {
        orgs: { type: 'string' },
        items: { type: 'string' },
        workers: { type: 'string' },
        database: { type: 'string' },
        'copy-of': { type: 'string' },
        server: { type: 'string' },
        force: { type: 'boolean' },
        'allow-remote': { type: 'boolean' },
      },
    }));
  } catch (error) {
    log((error as Error).message);
    log(LOAD_USAGE);
    return 2;
  }
  const text = (name: string): string | undefined => values[name] as string | undefined;
  const context: LoadContext = {
    server: text('server') ?? environment.LOAD_SERVER_URL ?? DEFAULT_SERVER,
    database: text('database') ?? DEFAULT_DATABASE,
    allowRemote: values['allow-remote'] === true,
    log,
    now: () => new Date(),
  };
  const orgs = whole(text('orgs'), DEFAULT_ORGS);
  const items = whole(text('items'), DEFAULT_ITEMS);
  const stop = new AbortController();
  const onStop = (): void => {
    if (stop.signal.aborted) process.exit(130);
    log('stopping after the batches being written; press Ctrl+C again to stop at once');
    stop.abort();
  };
  try {
    switch (command) {
      case 'plan':
        await plan(context, orgs, items);
        return 0;
      case 'run': {
        process.on('SIGINT', onStop);
        const options = {
          orgs,
          items,
          workers: whole(text('workers'), 4),
          force: values.force === true,
          copyOf: text('copy-of'),
          signal: stop.signal,
        };
        return (await run(context, options)) ? 0 : 130;
      }
      case 'status':
        await status(context);
        return 0;
      case 'measure':
        await measure(context);
        return 0;
      case 'drop':
        await drop(context);
        return 0;
      default:
        log(LOAD_USAGE);
        return 2;
    }
  } catch (error) {
    log(`error: ${(error as Error).message}`);
    return 1;
  } finally {
    process.off('SIGINT', onStop);
  }
}
