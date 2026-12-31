// The services of the edge and the runner (design 20.3.4; AGENTS.md "Services"; packages/api-kit
// README, "Reaching the database and other services"): one set per process, built from each merged
// package's factory. Route handlers read them with `services(c)`, jobs with `jobServices(job)`. The
// parser holds no secret and no database (7.7), so it gets none.
//
// Three services need each other. The adapters and W1-FAIL need W1-CRED's resolver, which needs
// W1-FAIL's breakers and the jobs' sender, and the jobs need the services they hand each run. So the
// adapters and W1-FAIL get a resolver that forwards to W1-CRED's once it is built, the sender forwards
// to `services.jobs`, and `start()` puts the started jobs there. Nothing calls any of them before
// `start()` resolves. The tool dispatcher reads each tool's service when the tool runs, so it may be
// built before the services its tools call.
//
// W1-OPS's telemetry starts first in `start()`, before any work, since core's metric and span helpers
// do nothing until it runs; it stops last but the database, so the last minute reaches the metric
// store. The runner's evaluator starts once the jobs run (it reads their metrics and pages through
// `failover`) and stops first (modules/ops/observability README, "What the server wires").

import { kmsKeyWrapperFromEnv } from '@devresponse/voice-adapter-kms-aws';
import { createR2Store, r2DeletionLogSettingsFromEnv } from '@devresponse/voice-adapter-storage-r2';
import {
  env as apiKitEnv,
  type CallTokens,
  type DomainServices,
  domain,
  type RequestAudit,
  type Services,
} from '@devresponse/voice-api-kit';
import { createAppointmentService } from '@devresponse/voice-appointments';
import { createBillingLimits, createEnrolments, createProductHolds } from '@devresponse/voice-billing-service';
import {
  createCodeMessageService,
  createMessageService,
  createVerificationService,
} from '@devresponse/voice-calls-messages';
import { createCallCommands, createCallHandoff } from '@devresponse/voice-calls-runner';
import {
  type BlobStore,
  type CredentialResolver,
  type OrgTransaction,
  type PlanFeature,
  referenceNumberGuard,
  type ToolServices,
} from '@devresponse/voice-contracts';
import type { Logger } from '@devresponse/voice-core';
import {
  createKeyWrapper,
  createOrgCredentials,
  createTerminationSecrets,
  credentialsEnv,
  type OrgCredentials,
  watchCredentialChanges,
} from '@devresponse/voice-credentials';
import { assertFailsClosed, createDatabase, createNotifications, dbEnv, withOrg } from '@devresponse/voice-db';
import { createEmailService } from '@devresponse/voice-email-service';
import { createOrgEventSink, createPlatformEventSink, stopEventHub } from '@devresponse/voice-events';
import { createFailoverServices } from '@devresponse/voice-failover';
import {
  type AdapterFactories,
  bindingStore,
  collectConsumers,
  collectJobs,
  createAdapterLookup,
  createRelayJobs,
  type JobSender,
  type Jobs,
  startJobs,
} from '@devresponse/voice-jobs';
import { createKnowledgePurge, createKnowledgeService, embeddingsSwitchEffect } from '@devresponse/voice-knowledge';
import { type Evaluator, startEvaluator, startTelemetry, type Telemetry } from '@devresponse/voice-observability';
import {
  createAuditLog,
  createContactService,
  createHeartbeat,
  createPeopleDirectory,
  kitPlatformClientFromEnv,
  orgApiEnv,
  planRolesFromEnv,
  useKitClient,
} from '@devresponse/voice-org-api';
import { createConsentService } from '@devresponse/voice-outbound-consent';
import { createTaskService, outboundDisabledMayCall } from '@devresponse/voice-outbound-tasks';
import { createLocalGreetingConverter, parserClientSettingsFromEnv } from '@devresponse/voice-parser';
import { stopQrScans } from '@devresponse/voice-qr-service';
import { createSmsService } from '@devresponse/voice-sms-service';
import { createToolDispatcher, orgTransactions } from '@devresponse/voice-tools';
import { createUploadService } from '@devresponse/voice-uploads';
import { type CodedAdaptersOptions, codedAdapters } from './adapters.ts';
import { callTokensFromConfig } from './app.ts';
import { callCapacity } from './capacity.ts';
import { createDeletionLog } from './deletion-log.ts';
import { discoverConsumers, discoverJobs, servicePackages } from './discovery.ts';
import { platformTrunkSwitchEffect } from './jobs.ts';
import { currentRuntime } from './role.ts';

/** How long after the caller's message a callback may first be dialled: 900 s (contracts QUESTIONS.md Q111). */
const CALLBACK_DELAY_SECONDS = 900;

/** The longest one statement may run: a request's caller has given up by then, a job's nightly purge has not. */
const STATEMENT_TIMEOUT_MS = { edge: 30_000, chat: 30_000, runner: 600_000 } as const;
/** The longest a transaction may sit between two statements before Postgres takes its connection and locks back. */
const IDLE_IN_TRANSACTION_MS = { edge: 60_000, chat: 60_000, runner: 300_000 } as const;

export interface ComposeOptions {
  role: 'edge' | 'runner' | 'chat';
  logger: Logger;
  /** The build's version (core VOICE_VERSION), which the heartbeat shows for this copy. */
  version: string;
  /** The service's clock. Default: the system's. */
  now?: () => Date;
  /** The Voice database. Default: DATABASE_URL (packages/db). */
  connectionString?: string;
  /**
   * Whether `start()` starts W1-OPS's telemetry (the metric store's export, and OTLP when configured)
   * and, in the runner, the evaluator. Default true. Off, the metrics and spans stay no-ops.
   */
  observability?: boolean;
  /**
   * The adapters the lookup serves, by dependency and adapter ID, given what the coded ones are given
   * (W1-CRED's resolver, the database, the logger, the clock). Default: every coded adapter
   * (adapters.ts). Check 1 on fakes (design 20.7) passes the contracts' fakes under the same IDs, so
   * a whole call runs through the assembled services with no vendor.
   */
  adapters?: (context: CodedAdaptersOptions) => AdapterFactories;
  /**
   * The deletion log's bucket (7.7 "Restores"; deletion-log.ts), never the files bucket. Default: R2's,
   * from its own settings (`r2DeletionLogSettingsFromEnv`). Check 1 on fakes passes a fake store, as it
   * passes the vendors' fakes, and reads the entries a deletion logged.
   */
  deletionLogStore?: BlobStore;
  /**
   * How often the runner's job scheduler checks for due schedules, in seconds (packages/jobs
   * `startJobs`). Default: pg-boss's (30). On a new database the scheduler first reads the schedules on
   * its next check, and only then runs the event relay every second; tests that wait on a module's
   * events pass 1.
   */
  cronMonitorIntervalSeconds?: number;
}

export interface ComposedServices {
  services: Services;
  /** W1-API's audit log, for `createApiApp({ audit })`. */
  audit: RequestAudit;
  /** The process's call tokens: the tool routes check with the instance call setup signs with (6.3). */
  callTokens: CallTokens;
  /**
   * Starts the telemetry, the adapter lookup, the jobs (the runner works them; the edge only sends),
   * the credentials cache's LISTEN, this copy's heartbeat and, in the runner, the evaluator. Rejects
   * when the database can't be reached.
   */
  start(): Promise<void>;
  /** Ends the open event streams, whose clients then open them again on another copy. Before the server closes. */
  endStreams(): void;
  /** Stops what `start` started and closes the database connections. Call it once, after the server and the runner stop. */
  stop(): Promise<void>;
}

/** Builds every wired service for one edge, runner or chat process. Opens no connection until `start()`. */
export function composeServices(options: ComposeOptions): ComposedServices {
  const { role, logger } = options;
  const now = options.now ?? (() => new Date());
  const connection = options.connectionString === undefined ? {} : { connectionString: options.connectionString };
  const statementMs = options.connectionString === undefined ? dbEnv.read().DATABASE_STATEMENT_TIMEOUT_MS : undefined;
  const db = createDatabase({
    ...connection,
    applicationName: `voice-${role}`,
    logger,
    limits: { statementMs: statementMs ?? STATEMENT_TIMEOUT_MS[role], idleMs: IDLE_IN_TRANSACTION_MS[role] },
  });
  const notifications = createNotifications({ ...connection, applicationName: `voice-${role}-listen`, logger });

  // W1-CRED's resolver, built below once W1-FAIL's breakers exist.
  let built: OrgCredentials | undefined;
  const credentialsOnceBuilt = (): OrgCredentials => {
    if (built === undefined) throw new Error('the credentials service is used before it is built (compose.ts)');
    return built;
  };
  const resolver: CredentialResolver = {
    credentialFor: (orgId, vendor) => credentialsOnceBuilt().credentialFor(orgId, vendor),
    byRouteToken: (vendor, routeToken) => credentialsOnceBuilt().byRouteToken(vendor, routeToken),
    byId: (id, version) => credentialsOnceBuilt().byId(id, version),
    reportFailure: (id, kind, reason, version) => credentialsOnceBuilt().reportFailure(id, kind, reason, version),
  };

  const lookup = createAdapterLookup({
    store: bindingStore(db),
    adapters: (options.adapters ?? codedAdapters)({ credentials: resolver, db, logger, now }),
    now: () => now().getTime(),
    logger,
  });
  const domains: Partial<DomainServices> = {};
  const services: Services = {
    db,
    adapters: lookup,
    jobs: jobsNotStarted(),
    notifications,
    now,
    logger,
    domains,
  };
  const send: JobSender = (definition, data, sendOptions) => services.jobs.send(definition, data, sendOptions);

  // W1-LIM's service is wired below; what an organization's tier has is asked of it when work runs.
  const hasFeature = (tx: OrgTransaction, feature: PlanFeature) => domain(services, 'limits').hasFeature(tx, feature);

  // W1-EVT
  const events = createOrgEventSink({ webhooksAllowed: (tx) => hasFeature(tx, 'webhooks') });
  const platformEvents = createPlatformEventSink();
  domains.events = events;
  domains.platformEvents = platformEvents;

  // W1-FAIL. An organization's own carrier account whose breaker opened is W1-CRED's to report
  // (failover QUESTIONS.md Q3); every opening is logged by W1-FAIL itself. W1-OPS pages later.
  const failover = createFailoverServices({
    db,
    lookup,
    credentials: resolver,
    credentialFailures: resolver,
    events: platformEvents,
    capacity: callCapacity(),
    // What a switch does beyond the binding (7.3; failover QUESTIONS.md Q14): an embeddings switch
    // queues the re-embed into a new index generation (knowledge QUESTIONS.md Q33), and a voice.inbound
    // switch queues the pass that points the operator's trunks at the engines in the new order
    // (jobs.ts, platform-trunk.ts; QUESTIONS.md Q12).
    effects: {
      embeddings: embeddingsSwitchEffect(send),
      'voice.inbound': platformTrunkSwitchEffect(send),
    },
    alerts: {
      breakerOpened: (opening) => {
        if (opening.account.kind !== 'org') return;
        return credentialsOnceBuilt().carrierWaiting(
          opening.account.credentialId,
          `the breaker on ${opening.dependency} ${opening.adapter} opened`,
        );
      },
    },
    logger,
    now,
  });
  domains.failover = failover.failover;
  domains.health = failover.health;

  // W1-CRED
  const credentialSettings = credentialsEnv.read();
  const keys = createKeyWrapper(credentialSettings, () => kmsKeyWrapperFromEnv());
  const credentials = createOrgCredentials({
    db,
    keys,
    values: credentialSettings,
    breakers: failover.breakers,
    adapters: lookup,
    events,
    send,
    mayUseOwnKeys: (orgId) => withOrg(db, orgId, (tx) => hasFeature(tx, 'own_keys')),
    logger,
    now,
  });
  built = credentials;
  domains.keys = keys;
  domains.credentials = credentials;
  domains.terminationSecrets = createTerminationSecrets({ db, keys, now });

  // W1-UPL, W1-PARSE's greeting converter, and the deletion log's own bucket (never `storage`).
  domains.uploads = createUploadService({ db, adapters: lookup, logger, now });
  domains.greetings = createLocalGreetingConverter(parserClientSettingsFromEnv());
  domains.deletionLog = createDeletionLog({
    store: options.deletionLogStore ?? createR2Store(r2DeletionLogSettingsFromEnv()),
    now,
    logger,
  });

  // W1-API: one kit client for the people lookup and the organization sync.
  const kit = kitPlatformClientFromEnv(orgApiEnv.read(), apiKitEnv.read().KIT_URL, { now });
  useKitClient(services, kit);
  domains.people = createPeopleDirectory({ kit, now });
  domains.planRoles = planRolesFromEnv(orgApiEnv.read(), apiKitEnv.read().KIT_URL, { now });
  domains.contacts = createContactService({ now });

  // W1-LIM, W1-KNOW, W1-APPT, W1-RUN
  const limits = createBillingLimits({ events, now });
  domains.limits = limits;
  domains.enrolments = createEnrolments({ db, limits });
  domains.productHolds = createProductHolds({ db, limits });
  // Search and warm-up read `adapters` and `domains.failover` when they run (knowledge QUESTIONS.md Q20, Q22).
  domains.knowledge = createKnowledgeService(services);
  domains.knowledgePurge = createKnowledgePurge({ db, adapters: lookup, now, logger });
  domains.appointments = createAppointmentService(services);
  domains.messages = createMessageService(services);
  // W2-EMAIL: mail with contacts; staff notices still send through `failover` directly.
  domains.email = createEmailService(services);
  // W2-RULES's guard replaces the contracts' reference one when it merges (appointments QUESTIONS.md Q16).
  domains.verification = createVerificationService(services, { numberGuard: referenceNumberGuard });
  domains.calls = createCallCommands(services);
  domains.handoff = createCallHandoff();

  // W2-CONS and W2-TASK, early for the pilot. No task is dialled in Wave 1: the stand-in answers
  // `outbound_disabled`, so every callback is held for the staff, until W2-DIAL wires its gatherer
  // over W2-RULES's mayCall here (briefs QUESTIONS.md Q38).
  domains.consent = createConsentService(services);
  // W2-SMS: texts out (caller verification's codes, inbox replies) and the carriers' sms webhooks call
  // setup verified. Each text goes through the carrier and account that hold its number.
  domains.sms = createSmsService(services);
  // One-time codes for a system outside Voice, such as AlloPages (contracts Q280).
  domains.codeMessages = createCodeMessageService(services);
  domains.tasks = createTaskService(services, {
    callbackDelaySeconds: CALLBACK_DELAY_SECONDS,
    mayCall: outboundDisabledMayCall,
  });

  // The integrator's call tokens (6.3), and W1-TOOLS's dispatcher.
  const callTokens = callTokensFromConfig(apiKitEnv.read(), now);
  domains.callTokens = callTokens;
  domains.toolDispatcher = createToolDispatcher({
    services: toolServicesWhenCalled(services),
    inTransaction: orgTransactions(db),
    logger,
  });

  const heartbeat = createHeartbeat({
    db,
    copy: { role, runtime: currentRuntime(), version: options.version },
    now,
    logger,
  });

  const observability = options.observability ?? true;
  let telemetry: Telemetry | undefined;
  let evaluator: Evaluator | undefined;
  let jobs: Jobs | undefined;
  let unwatch: (() => Promise<void>) | undefined;
  let started = false;
  return {
    services,
    audit: createAuditLog({ db }),
    callTokens,
    async start() {
      if (started) throw new Error('composeServices: start() is called once');
      started = true;
      await assertFailsClosed(db);
      if (observability) telemetry = startTelemetry({ role, version: options.version, logger, db });
      await lookup.start();
      jobs = await startJobs({
        db,
        services,
        definitions: [
          ...collectJobs(await discoverJobs(servicePackages())),
          ...createRelayJobs(collectConsumers(await discoverConsumers(servicePackages()))),
        ],
        work: role === 'runner',
        ...(role === 'runner' ? { events: platformEvents } : {}),
        logger,
        applicationName: `voice-${role}-jobs`,
        ...(options.cronMonitorIntervalSeconds === undefined
          ? {}
          : { cronMonitorIntervalSeconds: options.cronMonitorIntervalSeconds }),
        ...connection,
      });
      services.jobs = jobs;
      unwatch = await watchCredentialChanges(notifications, (orgId) => credentials.invalidate(orgId));
      await heartbeat.start();
      // Every runner copy starts one; a lease keeps the work to one copy at a time.
      if (observability && role === 'runner') evaluator = startEvaluator({ services });
    },
    endStreams: () => stopEventHub(services),
    async stop() {
      if (evaluator !== undefined) await settle('evaluator', () => (evaluator as Evaluator).stop(), logger);
      stopEventHub(services);
      await settle('scans of QR codes', () => stopQrScans(services), logger);
      await settle('heartbeat', () => heartbeat.stop(), logger);
      if (unwatch !== undefined) await settle('credentials watch', unwatch, logger);
      if (jobs !== undefined) await settle('jobs', () => (jobs as Jobs).stop(), logger);
      lookup.stop();
      if (telemetry !== undefined) await settle('telemetry', () => (telemetry as Telemetry).stop(), logger);
      await settle('notifications', () => notifications.close(), logger);
      await settle('database', () => db.destroy(), logger);
    },
  };
}

/** `services.jobs` until `start()`: every call rejects, since nothing may send before the jobs run. */
function jobsNotStarted(): Omit<Jobs, 'stop'> {
  const refuse = async (): Promise<never> => {
    throw new Error('the jobs have not started yet: composeServices().start() starts them');
  };
  return { send: refuse, retry: refuse, cancel: refuse, metrics: refuse, list: refuse, get: refuse };
}

/** Runs one shutdown step; a failure is logged, so the next steps still run. */
async function settle(what: string, step: () => Promise<unknown>, logger: Logger): Promise<void> {
  try {
    await step();
  } catch (error) {
    logger.error('a shutdown step failed', {
      step: what,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

const TOOL_SERVICE_KEYS = [
  'knowledge',
  'messages',
  'appointments',
  'verification',
  'consent',
  'calls',
  'tasks',
] as const satisfies readonly (keyof ToolServices)[];

/**
 * The tools' services, each read from `services.domains` when a tool calls it (`domain()`), since
 * `toolHandlers` takes them when the dispatcher is built. A service that isn't wired fails that tool
 * call with ServiceNotWiredError, as a route would.
 */
export function toolServicesWhenCalled(services: Services): ToolServices {
  const entries = TOOL_SERVICE_KEYS.map((key) => [key, serviceWhenCalled(services, key)] as const);
  return Object.fromEntries(entries) as unknown as ToolServices;
}

function serviceWhenCalled<K extends keyof ToolServices>(services: Services, key: K): ToolServices[K] {
  return new Proxy(Object.create(null) as ToolServices[K], {
    get(_target, method) {
      // Not a thenable, so awaiting it doesn't call `then` on the service.
      if (typeof method !== 'string' || method === 'then') return undefined;
      return (...args: unknown[]) => {
        const target = domain(services, key) as unknown as Record<string, unknown>;
        const call = target[method];
        if (typeof call !== 'function') throw new TypeError(`${key}.${method} is not a method of the wired service`);
        return call.apply(target, args);
      };
    },
  });
}
