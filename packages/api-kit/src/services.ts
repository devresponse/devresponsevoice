// How a route handler or a job reaches what lies outside its own package (AGENTS.md rules 3 and 4,
// "Services"; apps/server QUESTIONS.md Q5): the database, the active adapters, the jobs, the database's
// notifications, the clock,
// the logger, and other packages' services through their contracts interfaces. The composition root,
// apps/server, builds one `Services` per process and wires the real implementations (design 20.3.4);
// a package's tests build one from the contracts' fakes and the test database. A package never opens a
// database pool, an adapter lookup or a jobs handle, and never constructs another package's service.
//
// Routes are module-level routers (`src/routes.ts`), so the server hands each request its services
// through the request context (`createApiApp({ services })`); a job's run gets them through `startJobs`'s
// `services` option, as `job.services`.

import type {
  AdapterLookup,
  BillingLimits,
  CallHandoff,
  CodeMessageService,
  ContactService,
  CredentialResolver,
  DeletionLog,
  DialerProgress,
  EmailService,
  Enrolments,
  EventSink,
  Failover,
  GreetingConverter,
  HealthRecorder,
  KeyWrapper,
  KnowledgePurge,
  OrgTransaction,
  PeopleDirectory,
  PlanRoles,
  ProductHolds,
  SmsService,
  TerminationSecrets,
  ToolDispatcher,
  ToolServices,
  UploadService,
} from '@devresponse/voice-contracts';
import type { Logger } from '@devresponse/voice-core';
import type { Notifications, PlatformTransaction, VoiceDatabase } from '@devresponse/voice-db';
import type { Jobs } from '@devresponse/voice-jobs';
import type { Context } from 'hono';
import type { Kysely } from 'kysely';
import type { CallTokens } from './call-token.ts';
import type { ApiEnv } from './context.ts';

/**
 * Other packages' services, by contracts interface, each under the package that implements it. The
 * server wires each one once its package has merged, so a key may be missing until then: `domain()`
 * says so. Adding a key is the integrator's (a contract change request, design 20.3.3).
 */
export interface DomainServices extends ToolServices {
  /** W1-EVT: an organization's events, written in its transaction (10.5). */
  events: EventSink<OrgTransaction>;
  /** W1-EVT: operator events (`vendor.*`, `job.dead`, `credential.invalid`), in a platform transaction. */
  platformEvents: EventSink<PlatformTransaction>;
  /** W1-CRED: envelope encryption of stored secrets (7.5). */
  keys: KeyWrapper;
  /** W1-CRED: whose vendor account a piece of work uses (7.5 "Resolution"). */
  credentials: CredentialResolver;
  /**
   * W1-CRED: each trunk's termination password, which `drv ops prepare` and the rotation job set around
   * `Carrier.ensureTrunk` and the dialer reads (7.3; contracts Q244).
   */
  terminationSecrets: TerminationSecrets;
  /** W1-FAIL: runs work on the active adapter and records the outcome (7.2). */
  failover: Failover;
  /** W1-FAIL: health samples and breakers (7.3). */
  health: HealthRecorder;
  /** W1-PARSE: converts an uploaded greeting into an engine's clip format (7.7 "Greetings"). */
  greetings: GreetingConverter;
  /** W1-UPL: uploads other packages attach and release (10.9). */
  uploads: UploadService;
  /** W1-API: whom to email in an organization (6.4 "People details"). */
  people: PeopleDirectory;
  /** The organization API: the role an organization's tier is in AUTH, which billing sends (contracts Q284). */
  planRoles: PlanRoles;
  /** W1-API: the organization's contacts (8 `contacts`). */
  contacts: ContactService;
  /** W1-LIM: limits and counters (14.4, 14.5). */
  limits: BillingLimits;
  /** Billing: the account of a business another product verified (contracts Q285). */
  enrolments: Enrolments;
  /** Billing: credits a product takes from such an account for its own AI work (contracts Q287). */
  productHolds: ProductHolds;
  /**
   * W1-KNOW: what the organization purge asks of knowledge: dropping its spaces in the search indexes
   * outside the database before the rows go, and the vector indexes' upkeep after (7.7; contracts Q257).
   */
  knowledgePurge: KnowledgePurge;
  /**
   * W2-EMAIL: mail to an organization's contacts, written as the email module in the caller's
   * transaction and sent by its job (modules/email/service). Staff notices don't use it.
   */
  email: EmailService;
  /** W2-DIAL: how a placed call's legs went (11.2). */
  dialer: DialerProgress;
  /**
   * W2-SMS: texts out from the organization's numbers, and the carriers' `sms` webhooks that call
   * setup verified (modules/sms/service; contracts domains/sms.ts).
   */
  sms: SmsService;
  /**
   * One-time codes sent for a system outside Voice, by text or automated call, and the webhooks of those
   * calls that call setup verified (modules/calls/messages; contracts Q280).
   */
  codeMessages: CodeMessageService;
  /**
   * The integrator (api-kit's `createCallTokens`, from CALL_TOKEN_KEYS): call setup and the dialer
   * sign each call's token with it (6.3; contracts Q259). The tool routes check tokens with the same
   * instance (`createApiApp({ callTokens })`).
   */
  callTokens: CallTokens;
  /**
   * W1-RUN: hands a call that call setup or the dialer wrote to the runners, in the same transaction
   * (9.1 step 5; contracts Q258).
   */
  handoff: CallHandoff;
  /**
   * W1-TOOLS: runs one tool call in its own transaction as the organization (10.3). The tool routes
   * use it, and the runner (W1-RUN) calls it directly with client delegation (4.3, 10.2).
   */
  toolDispatcher: ToolDispatcher;
  /**
   * The integrator (apps/server): the deletion log outside the database, which infra's replay reads
   * after a restore (7.7 "Restores"; contracts Q245, Q254). W1-KNOW and W1-API log every change of a
   * `deletions` row through it; it writes to a bucket of its own, never through `adapterFor('storage')`.
   */
  deletionLog: DeletionLog;
}

export type DomainServiceKey = keyof DomainServices;

/** Everything a route handler or a job reaches beyond its own package. */
export interface Services {
  /** The Voice database. Open `withOrg` or `withPlatform` on it (packages/db); a bare query is refused. */
  db: Kysely<VoiceDatabase>;
  /** The active adapter for each dependency (7.2). Code never names a vendor. */
  adapters: AdapterLookup;
  /**
   * The jobs (packages/jobs): `send` from a route, and `list`, `get`, `retry`, `cancel` and `metrics`
   * for the operator's job routes. A job's run may also use its own `job.send`.
   */
  jobs: Omit<Jobs, 'stop'>;
  /**
   * LISTEN on the process's one notification connection (packages/db `Notifications`), for wake-ups
   * such as the events stream's and the credentials cache's. A notification is a hint to look, never
   * the data: one sent while the connection was down is lost, and `onReconnect` says to catch up.
   */
  notifications: Notifications;
  /** The service's clock. Use it, never `new Date()`, so tests can fix the time. */
  now: () => Date;
  logger: Logger;
  /** Other packages' services, as wired so far. Read one with `domain()`. */
  domains: Partial<DomainServices>;
}

/** A route or a job asked for a service the server doesn't have: a wiring mistake, answered as a 500. */
export class ServicesMissingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ServicesMissingError';
  }
}

/** A package's service that the server hasn't wired yet. */
export class ServiceNotWiredError extends Error {
  readonly key: DomainServiceKey;
  constructor(key: DomainServiceKey) {
    super(`the "${key}" service is not wired on this server yet (apps/server; AGENTS.md "Services")`);
    this.name = 'ServiceNotWiredError';
    this.key = key;
  }
}

/** The services of the request's process, for a route handler. */
export function services(c: Context<ApiEnv>): Services {
  const found = c.get('services');
  if (found === undefined) {
    throw new ServicesMissingError('this app was built without services: pass them to createApiApp({ services })');
  }
  return found;
}

/** The services a job's run was started with (`startJobs({ services })`). */
export function jobServices(job: { readonly services: unknown }): Services {
  if (!isServices(job.services)) {
    throw new ServicesMissingError(
      'this job runner was started without services: pass them to startJobs({ services })',
    );
  }
  return job.services;
}

/** Another package's service. Throws `ServiceNotWiredError` while the server has none. */
export function domain<K extends DomainServiceKey>(from: Services, key: K): DomainServices[K] {
  const found = from.domains[key];
  if (found === undefined) throw new ServiceNotWiredError(key);
  return found as DomainServices[K];
}

function isServices(value: unknown): value is Services {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Partial<Services>;
  return (
    candidate.db !== undefined &&
    candidate.adapters !== undefined &&
    candidate.jobs !== undefined &&
    typeof candidate.notifications?.listen === 'function' &&
    typeof candidate.now === 'function' &&
    candidate.logger !== undefined &&
    typeof candidate.domains === 'object' &&
    candidate.domains !== null
  );
}
