// Starts one role: ROLE=edge|runner|parser, PORT (default 8080). Runs unchanged on Bun 1.4 and
// Node 24 (design 5): `bun apps/server/src/main.ts` or `node apps/server/src/main.ts`.
// Refuses to start unless the runtime reads the pinned time zone data (./tz.ts), and unless the
// environment holds every variable the role's packages declare (core `checkEnv`; the parser is asked
// only for what it declares, 7.7). The edge also refuses an undeclared route (10.8; app.ts).

import { env as apiEnv } from '@devresponse/voice-api-kit';
import { checkEnv, coreEnv, createLogger, discoverEnv } from '@devresponse/voice-core';
import { buildEdgeApp } from './app.ts';
import { discoverRouters, servicePackages } from './discovery.ts';
import { env as serverEnv } from './env.ts';
import { currentRuntime, parseRole } from './role.ts';
import { startServer } from './server.ts';
import { assertPinnedTz } from './tz.ts';

const role = parseRole(process.env.ROLE);
const port = Number.parseInt(process.env.PORT ?? '8080', 10);
if (!Number.isInteger(port) || port < 0 || port > 65_535) {
  throw new Error(`PORT must be a port number; got ${JSON.stringify(process.env.PORT)}`);
}
assertPinnedTz();
checkEnv(await discoverEnv(), role);
const logger = createLogger({ level: coreEnv.read().LOG_LEVEL, bindings: { role } });

let fetch: ((request: Request) => Response | Promise<Response>) | undefined;
if (role === 'edge') {
  const config = { ...serverEnv.read(), ...apiEnv.read() };
  const routers = (await discoverRouters(servicePackages())).map((found) => found.router);
  const api = buildEdgeApp({ config, routers, logger });
  fetch = api.app.fetch;
}

const server = await startServer({ role, port, ...(fetch === undefined ? {} : { fetch }) });
logger.info('started', { runtime: currentRuntime(), port: server.port });

let stopping = false;
const stop = (signal: string): void => {
  if (stopping) return;
  stopping = true;
  logger.info('stopping', { signal });
  server.close().then(
    () => process.exit(0),
    () => process.exit(1),
  );
};
process.on('SIGTERM', () => stop('SIGTERM'));
process.on('SIGINT', () => stop('SIGINT'));
