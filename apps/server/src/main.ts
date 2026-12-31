// Starts one role: ROLE=edge|runner|parser|chat, PORT (default 8080). Runs unchanged on Bun 1.4 and
// Node 24 (design 5): `bun apps/server/src/main.ts` or `node apps/server/src/main.ts`.
// Refuses to start unless the runtime reads the pinned time zone data (./tz.ts), and unless the
// environment holds every variable the role's packages declare (core `checkEnv`; the parser is asked
// only for what it declares, 7.7). The edge also refuses an undeclared route (10.8; app.ts).
//
//   edge    the API, over the services of compose.ts; the jobs are sent, not worked
//   runner  the same services, the call runner (W1-RUN) and the jobs' workers; /healthz only
//   chat    the edge's app, serving only the public text chat (21.2) and /healthz; the edge leaves that
//           to it once CHAT_ON_EDGE is off
//   parser  the parser's private endpoints (W1-PARSE) and /healthz, with no database and no secret
//
// The edge, the runner and the chat need a migrated database to start (Railway's pre-deploy command,
// infra/railway/migrate.sh). On SIGTERM the edge stops taking requests and
// finishes those it has (server.ts), the runner drains its calls
// (9.3) and the parser its files, then each closes what it opened and exits.
//
// The edge's and the runner's every log line passes W1-OPS's log tap, which counts the warnings and
// errors by message for the page rules and the digest; compose.ts starts their telemetry and the
// runner's evaluator. The parser exports nothing, so it gets neither (QUESTIONS.md Q10).

import { env as apiEnv } from '@devresponse/voice-api-kit';
import { checkEnv, coreEnv, createLogger, discoverEnv } from '@devresponse/voice-core';
import { buildEdgeApp, buildHealthOnlyApp, limitToServed } from './app.ts';
import { connectorFromConfig, withConnector } from './connector.ts';
import { discoverRouters, servicePackages } from './discovery.ts';
import { env as serverEnv } from './env.ts';
import { currentRuntime, parseRole } from './role.ts';
import { type RunningServer, startServer } from './server.ts';
import { assertPinnedTz } from './tz.ts';

const role = parseRole(process.env.ROLE);
const port = Number.parseInt(process.env.PORT ?? '8080', 10);
if (!Number.isInteger(port) || port < 0 || port > 65_535) {
  throw new Error(`PORT must be a port number; got ${JSON.stringify(process.env.PORT)}`);
}
assertPinnedTz();
checkEnv(await discoverEnv(), role);
const core = coreEnv.read();
// Imported only for the edge and the runner, so the parser never loads the services' packages.
const tap = role === 'parser' ? undefined : (await import('@devresponse/voice-observability')).createLogTap();
const logger = createLogger({
  level: core.LOG_LEVEL,
  bindings: { role },
  ...(tap === undefined ? {} : { write: tap.write }),
});

type Fetch = (request: Request) => Response | Promise<Response>;

/** What a role runs: its HTTP answer, and what it does on SIGTERM before the server closes and after. */
interface RoleParts {
  fetch?: Fetch;
  /** Before the server closes: the runner's and the parser's drain, and the end of the event streams. */
  drain?: () => Promise<void>;
  /** After the server closed. */
  close?: () => Promise<void>;
}

async function withServices(which: 'edge' | 'runner' | 'chat'): Promise<RoleParts> {
  // Imported here, so the parser never loads the services' packages.
  const { composeServices } = await import('./compose.ts');
  const composed = composeServices({ role: which, logger, version: core.VOICE_VERSION });
  await composed.start();
  if (which !== 'runner') {
    const config = { ...serverEnv.read(), ...apiEnv.read() };
    const routers = (await discoverRouters(servicePackages())).map((found) => found.router);
    const api = buildEdgeApp({
      config,
      routers,
      logger,
      services: composed.services,
      audit: composed.audit,
      callTokens: composed.callTokens,
      role: which,
    });
    // Claude's connectors (10.11) are the edge's alone: the chat role serves visitors only.
    const { orgApiEnv } = await import('@devresponse/voice-org-api');
    const connector = which === 'edge' ? connectorFromConfig({ ...config, ...orgApiEnv.read() }, api, logger) : null;
    const answer = withConnector((request) => api.app.fetch(request), connector);
    const chat = which === 'chat' ? 'only' : config.CHAT_ON_EDGE ? 'with' : 'without';
    // The event streams end first: they never would on their own, and the server waits for its requests.
    return {
      fetch: limitToServed(answer, chat),
      drain: async () => composed.endStreams(),
      close: () => composed.stop(),
    };
  }
  const { createCallRunner } = await import('@devresponse/voice-calls-runner');
  const runner = createCallRunner({ services: composed.services });
  await runner.start();
  return {
    drain: async () => {
      await runner.drain();
      await runner.stop();
    },
    close: () => composed.stop(),
  };
}

async function parser(): Promise<RoleParts> {
  const { createParserApp } = await import('@devresponse/voice-parser');
  const parserApp = createParserApp({ logger });
  // `/healthz` stays the server's; the parser's own check is `/check` (modules/knowledge/parser README).
  const health = buildHealthOnlyApp('parser');
  return {
    fetch: (request) =>
      new URL(request.url).pathname === '/healthz' ? health.fetch(request) : parserApp.app.fetch(request),
    drain: () => parserApp.drain(),
  };
}

const parts = role === 'parser' ? await parser() : await withServices(role);
const server: RunningServer = await startServer({
  role,
  port,
  ...(parts.fetch === undefined ? {} : { fetch: parts.fetch }),
});
logger.info('started', { runtime: currentRuntime(), port: server.port, version: core.VOICE_VERSION });

let stopping = false;
async function stop(signal: string): Promise<void> {
  if (stopping) return;
  stopping = true;
  logger.info('stopping', { signal });
  let failed = false;
  for (const step of [parts.drain, () => server.close(), parts.close]) {
    if (step === undefined) continue;
    try {
      await step();
    } catch (error) {
      failed = true;
      logger.error('stopping failed', { signal, error: error instanceof Error ? error.message : String(error) });
    }
  }
  process.exit(failed ? 1 : 0);
}
process.on('SIGTERM', () => void stop('SIGTERM'));
process.on('SIGINT', () => void stop('SIGINT'));
