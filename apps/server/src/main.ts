// Starts one role: ROLE=edge|runner|parser, PORT (default 8080). Runs unchanged on Bun 1.4 and
// Node 24 (design 5): `bun apps/server/src/main.ts` or `node apps/server/src/main.ts`.
// Refuses to start unless the runtime reads the pinned time zone data (./tz.ts).

import { currentRuntime, parseRole } from './role.ts';
import { startServer } from './server.ts';
import { assertPinnedTz } from './tz.ts';

const role = parseRole(process.env.ROLE);
const port = Number.parseInt(process.env.PORT ?? '8080', 10);
if (!Number.isInteger(port) || port < 0 || port > 65_535) {
  throw new Error(`PORT must be a port number; got ${JSON.stringify(process.env.PORT)}`);
}
assertPinnedTz();

const server = await startServer({ role, port });
console.log(JSON.stringify({ msg: 'started', role, runtime: currentRuntime(), port: server.port }));

let stopping = false;
const stop = (signal: string): void => {
  if (stopping) return;
  stopping = true;
  console.log(JSON.stringify({ msg: 'stopping', role, signal }));
  server.close().then(
    () => process.exit(0),
    () => process.exit(1),
  );
};
process.on('SIGTERM', () => stop('SIGTERM'));
process.on('SIGINT', () => stop('SIGINT'));
