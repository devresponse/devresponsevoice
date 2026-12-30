// 10.4 "Operator endpoints (/v1/ops)": organizations, vendors, the search index, routes and drills,
// credentials, usage, jobs, calls, do-not-call and DNCL, audit, health and the live events stream.
// Only `voice.ops.*` holders reach them, never with DR-Act-As (contracts `ROUTE_SCOPES`).

import {
  AdapterLevelSchema,
  BindingModeSchema,
  CredentialStatusSchema,
  DependencySchema,
  KitOrganizationStatusSchema,
  PaidBySchema,
  VendorSchema,
} from '@devresponse/voice-contracts';
import { z } from '@hono/zod-openapi';
import { PageQuerySchema, pageSchema } from '../../paging.ts';
import { defineRoute, jsonResponse } from '../../route.ts';
import {
  AcceptedSchema,
  E164,
  Id,
  IdParams,
  Language,
  Stamps,
  Timestamp,
  TimeZone,
  text,
  UsageKindSchema,
} from '../shared.ts';
import { AuditEntrySchema, CallSchema } from '../v1/calls.ts';
import { EventStreamHeadersSchema, eventStreamResponse } from '../v1/files.ts';

const tags = ['Operator'];

// Organizations ----------------------------------------------------------------------------------

/** The allowances of a managed account (14.7 `billing_accounts`), per cycle. */
export const ManagedAllowancesSchema = z
  .object({
    voice_minutes: z.number().int().nonnegative().max(1_000_000),
    text_segments: z.number().int().nonnegative().max(1_000_000),
    transfers: z.number().int().nonnegative().max(1_000_000),
    phone_numbers: z.number().int().nonnegative().max(10_000),
    ai_credits: z.number().int().nonnegative().max(100_000_000).optional().meta({
      description: 'AI credits a month. Left out, what the minutes, texts and transfers cost.',
    }),
  })
  .meta({ id: 'ManagedAllowances' });

export const OpsOrgSchema = z
  .object({
    id: Id.meta({ description: "The kit's organization ID." }),
    name: z.string(),
    kit_status: KitOrganizationStatusSchema,
    suspended_at: Timestamp.nullable(),
    outbound_allowed: z.boolean().meta({ description: 'The operator allows outbound calling for it.' }),
    allowances: ManagedAllowancesSchema.nullable().meta({
      description: 'Set on a managed account; null otherwise.',
    }),
    ...Stamps,
  })
  .meta({ id: 'OpsOrg' });

export const OpsOrgEnableSchema = z
  .object({ timezone: TimeZone, locale: Language })
  .meta({ id: 'OpsOrgEnable', description: 'Enables Voice for a kit organization.' });

export const OpsOrgPatchSchema = z
  .object({
    outbound_allowed: z.boolean().optional(),
    allowances: ManagedAllowancesSchema.optional().meta({
      description: 'A billing change: also needs voice.billing.manage.',
    }),
  })
  .meta({ id: 'OpsOrgPatch' });

const OrgActionSchema = z.object({ reason: text(500) }).meta({ id: 'OpsOrgAction' });

export const listOpsOrgs = defineRoute(
  { group: 'ops.orgs' },
  {
    method: 'get',
    path: '/v1/ops/orgs',
    operationId: 'listOpsOrgs',
    tags,
    summary: 'Every organization with Voice enabled',
    request: { query: PageQuerySchema.extend({ suspended: z.enum(['true', 'false']).optional() }) },
    responses: { 200: jsonResponse(pageSchema(OpsOrgSchema, 'OpsOrg'), 'A page of organizations.') },
  },
);

export const enableOpsOrg = defineRoute(
  { group: 'ops.orgs' },
  {
    method: 'put',
    path: '/v1/ops/orgs/{id}',
    operationId: 'enableOpsOrg',
    tags,
    summary: 'Enable Voice for a kit organization',
    request: {
      params: IdParams,
      body: { content: { 'application/json': { schema: OpsOrgEnableSchema } }, required: true },
    },
    responses: { 200: jsonResponse(OpsOrgSchema, 'The organization.') },
  },
);

export const getOpsOrg = defineRoute(
  { group: 'ops.orgs' },
  {
    method: 'get',
    path: '/v1/ops/orgs/{id}',
    operationId: 'getOpsOrg',
    tags,
    summary: 'One organization',
    request: { params: IdParams },
    responses: { 200: jsonResponse(OpsOrgSchema, 'The organization.') },
  },
);

export const patchOpsOrg = defineRoute(
  {
    group: 'ops.orgs',
    ifMatch: true,
    extraPermissions: [
      {
        table: 'OPS_ORG_CHANGE_EXTRA_PERMISSIONS',
        when: '`allowances` is in the body',
        permission: 'voice.billing.manage',
      },
    ],
  },
  {
    method: 'patch',
    path: '/v1/ops/orgs/{id}',
    operationId: 'patchOpsOrg',
    tags,
    summary: 'Change allowances or turn outbound calling on or off',
    request: {
      params: IdParams,
      body: { content: { 'application/json': { schema: OpsOrgPatchSchema } }, required: true },
    },
    responses: { 200: jsonResponse(OpsOrgSchema, 'The organization as changed.') },
  },
);

export const suspendOpsOrg = defineRoute(
  { group: 'ops.orgs' },
  {
    method: 'post',
    path: '/v1/ops/orgs/{id}/suspend',
    operationId: 'suspendOpsOrg',
    tags,
    summary: 'Suspend an organization: no calls in or out',
    request: {
      params: IdParams,
      body: { content: { 'application/json': { schema: OrgActionSchema } }, required: true },
    },
    responses: { 200: jsonResponse(OpsOrgSchema, 'The organization, suspended.') },
  },
);

export const resumeOpsOrg = defineRoute(
  { group: 'ops.orgs' },
  {
    method: 'post',
    path: '/v1/ops/orgs/{id}/resume',
    operationId: 'resumeOpsOrg',
    tags,
    summary: 'Resume a suspended organization',
    request: {
      params: IdParams,
      body: { content: { 'application/json': { schema: OrgActionSchema } }, required: true },
    },
    responses: { 200: jsonResponse(OpsOrgSchema, 'The organization, resumed.') },
  },
);

// Vendors (7.1 to 7.3) ----------------------------------------------------------------------------

export const VendorBindingSchema = z
  .object({
    dependency: DependencySchema,
    active_adapter: z.string(),
    mode: BindingModeSchema,
    adapters: z
      .array(
        z.object({
          id: z.string(),
          level: AdapterLevelSchema,
          healthy: z.boolean(),
          breaker: z.enum(['closed', 'open', 'half_open']),
          checked_at: Timestamp.nullable(),
        }),
      )
      .meta({
        description:
          "Every adapter of the binding, in the binding's order: the first is the primary, the one switch-back moves to.",
      }),
  })
  .meta({ id: 'VendorBinding' });

const DependencyParams = z.object({
  dependency: DependencySchema.meta({ param: { name: 'dependency', in: 'path' } }),
});

const VendorSwitchSchema = z
  .object({
    to: z
      .string()
      .min(1)
      .max(64)
      .optional()
      .meta({ description: 'The adapter to move to; the next Ready one when left out.' }),
    reason: text(500),
  })
  .meta({ id: 'VendorSwitch' });

const paymentsSwitch = [
  { table: 'VENDOR_SWITCH_EXTRA_PERMISSIONS', when: '`dependency` is `payments`', permission: 'voice.billing.manage' },
] as const;

export const listVendors = defineRoute(
  { group: 'ops.vendors' },
  {
    method: 'get',
    path: '/v1/ops/vendors',
    operationId: 'listVendors',
    tags,
    summary: 'Bindings, levels, health and breakers',
    responses: {
      200: jsonResponse(
        z.object({ items: z.array(VendorBindingSchema) }).meta({ id: 'VendorBindings' }),
        'Every binding.',
      ),
    },
  },
);

function vendorAction(
  action: 'failover' | 'switch-back' | 'prepare',
  operationId: string,
  summary: string,
  switches: boolean,
) {
  return defineRoute(
    { group: 'ops.vendors', ...(switches ? { extraPermissions: paymentsSwitch } : {}) },
    {
      method: 'post',
      path: `/v1/ops/vendors/{dependency}/${action}`,
      operationId,
      tags,
      summary,
      request: {
        params: DependencyParams,
        body: { content: { 'application/json': { schema: VendorSwitchSchema } }, required: true },
      },
      responses: { 200: jsonResponse(VendorBindingSchema, 'The binding.') },
    },
  );
}

export const failoverVendor = vendorAction('failover', 'failoverVendor', 'Move a dependency to another adapter', true);
export const switchBackVendor = vendorAction(
  'switch-back',
  'switchBackVendor',
  'Move a dependency back to its first adapter',
  true,
);
export const prepareVendor = vendorAction('prepare', 'prepareVendor', 'Make an adapter ready to take over', false);

// Search index (7.6) -----------------------------------------------------------------------------

export const SearchIndexSchema = z
  .object({
    active_adapter: z.string(),
    outbox_lag_seconds: z.number().nonnegative(),
    orgs: z.array(
      z.object({
        org_id: Id,
        adapter: z.string(),
        generation: z.number().int().nonnegative(),
        status: z.enum(['building', 'active', 'retired']),
        chunk_count: z.number().int().nonnegative(),
        verified_at: Timestamp.nullable(),
      }),
    ),
  })
  .meta({ id: 'SearchIndex' });

export const getSearchIndex = defineRoute(
  { group: 'ops.search_index' },
  {
    method: 'get',
    path: '/v1/ops/search-index',
    operationId: 'getSearchIndex',
    tags,
    summary: "The active search adapter, each organization's generation and counts, outbox lag",
    responses: { 200: jsonResponse(SearchIndexSchema, 'The search index.') },
  },
);

export const resyncSearchIndex = defineRoute(
  { group: 'ops.search_index' },
  {
    method: 'post',
    path: '/v1/ops/search-index/orgs/{id}/resync',
    operationId: 'resyncSearchIndex',
    tags,
    summary: "Rebuild one organization's index from the database",
    request: { params: IdParams },
    responses: { 202: jsonResponse(AcceptedSchema, 'The rebuild is queued.') },
  },
);

// Routes and drills -------------------------------------------------------------------------------

export const DrillSchema = z
  .object({
    id: Id,
    scenario: z.string(),
    status: z.enum(['running', 'passed', 'failed']),
    started_at: Timestamp,
    ended_at: Timestamp.nullable(),
    results: z.array(z.object({ step: z.string(), ok: z.boolean(), detail: z.string().nullable() })),
  })
  .meta({ id: 'Drill' });

export const testOutboundRoute = defineRoute(
  { group: 'ops.routes' },
  {
    method: 'post',
    path: '/v1/ops/routes/{route}/test',
    operationId: 'testOutboundRoute',
    tags,
    summary: 'Place a test call on one outbound route',
    request: {
      params: z.object({
        route: z
          .string()
          .min(1)
          .max(64)
          .meta({ param: { name: 'route', in: 'path' } }),
      }),
      body: {
        content: { 'application/json': { schema: z.object({ to: E164 }).meta({ id: 'RouteTest' }) } },
        required: true,
      },
    },
    responses: { 202: jsonResponse(DrillSchema, 'The test, running.') },
  },
);

export const startDrill = defineRoute(
  { group: 'ops.routes' },
  {
    method: 'post',
    path: '/v1/ops/drills/{scenario}',
    operationId: 'startDrill',
    tags,
    summary: 'Start a failure drill',
    request: {
      params: z.object({
        scenario: z
          .string()
          .min(1)
          .max(64)
          .meta({ param: { name: 'scenario', in: 'path' } }),
      }),
    },
    responses: { 202: jsonResponse(DrillSchema, 'The drill, running.') },
  },
);

export const getDrill = defineRoute(
  { group: 'ops.routes' },
  {
    method: 'get',
    path: '/v1/ops/drills/{id}',
    operationId: 'getDrill',
    tags,
    summary: 'A drill and its results',
    request: { params: IdParams },
    responses: { 200: jsonResponse(DrillSchema, 'The drill.') },
  },
);

// Credentials ------------------------------------------------------------------------------------

export const OpsCredentialSchema = z
  .object({
    id: Id,
    org_id: Id,
    vendor: VendorSchema,
    status: CredentialStatusSchema,
    checked_at: Timestamp.nullable(),
  })
  .meta({ id: 'OpsCredential', description: 'Status only, never secrets.' });

export const listOpsCredentials = defineRoute(
  { group: 'ops.credentials' },
  {
    method: 'get',
    path: '/v1/ops/credentials',
    operationId: 'listOpsCredentials',
    tags,
    summary: "Organizations' own keys, by status",
    request: { query: PageQuerySchema.extend({ status: CredentialStatusSchema.optional() }) },
    responses: { 200: jsonResponse(pageSchema(OpsCredentialSchema, 'OpsCredential'), 'A page of credentials.') },
  },
);

export const recheckOpsCredential = defineRoute(
  { group: 'ops.credentials' },
  {
    method: 'post',
    path: '/v1/ops/credentials/{id}/recheck',
    operationId: 'recheckOpsCredential',
    tags,
    summary: 'Check a key with its vendor now',
    request: { params: IdParams },
    responses: { 200: jsonResponse(OpsCredentialSchema, 'The credential with its new status.') },
  },
);

// Usage and costs --------------------------------------------------------------------------------

export const OpsUsageSchema = z
  .object({
    period: z.string(),
    lines: z.array(
      z.object({
        org_id: Id,
        vendor: z.string(),
        kind: UsageKindSchema,
        paid_by: PaidBySchema,
        quantity: z.number().int().nonnegative(),
      }),
    ),
  })
  .meta({ id: 'OpsUsage' });

export const getOpsUsage = defineRoute(
  { group: 'ops.usage' },
  {
    method: 'get',
    path: '/v1/ops/usage',
    operationId: 'getOpsUsage',
    tags,
    summary: 'Usage and costs across organizations',
    request: {
      query: z.object({
        period: z
          .string()
          .regex(/^\d{4}-\d{2}$/)
          .optional(),
        org: Id.optional(),
        vendor: z.string().max(64).optional(),
        paid_by: PaidBySchema.optional(),
      }),
    },
    responses: { 200: jsonResponse(OpsUsageSchema, 'The usage.') },
  },
);

// Jobs -------------------------------------------------------------------------------------------

const JobStatusSchema = z
  .enum(['created', 'retry', 'active', 'completed', 'cancelled', 'failed'])
  .meta({ id: 'JobStatus' });

export const JobSchema = z
  .object({
    id: Id,
    name: z.string(),
    org_id: Id.nullable(),
    status: JobStatusSchema,
    attempts: z.number().int().nonnegative(),
    last_error: z.string().nullable(),
    created_at: Timestamp,
    updated_at: Timestamp,
  })
  .meta({ id: 'Job' });

export const listJobs = defineRoute(
  { group: 'ops.jobs' },
  {
    method: 'get',
    path: '/v1/ops/jobs',
    operationId: 'listJobs',
    tags,
    summary: 'Jobs, such as the failed ones',
    request: { query: PageQuerySchema.extend({ status: JobStatusSchema.optional() }) },
    responses: { 200: jsonResponse(pageSchema(JobSchema, 'Job'), 'A page of jobs.') },
  },
);

function jobAction(action: 'retry' | 'cancel', summary: string) {
  return defineRoute(
    { group: 'ops.jobs' },
    {
      method: 'post',
      path: `/v1/ops/jobs/{id}/${action}`,
      operationId: `${action}Job`,
      tags,
      summary,
      request: { params: IdParams },
      responses: { 200: jsonResponse(JobSchema, 'The job.') },
    },
  );
}

export const retryJob = jobAction('retry', 'Run a failed job again');
export const cancelJob = jobAction('cancel', 'Cancel a job');

// Dead letters of the event relay ----------------------------------------------------------------

const DeadLetterStatusSchema = z.enum(['dead', 'replayed', 'discarded']).meta({ id: 'DeadLetterStatus' });

const ConsumerName = z
  .string()
  .min(1)
  .max(63)
  .regex(/^[a-z][a-z0-9_]*$/)
  .meta({ description: 'The consumer that gave up on the event, such as `inbox_chat`.' });

export const DeadLetterSchema = z
  .object({
    consumer: ConsumerName,
    event_id: z.uuid(),
    module: z.string().meta({ description: 'The module whose outbox holds the event.' }),
    event_type: z.string().meta({ description: 'Such as `chat.handoff.requested.v1`.' }),
    org_id: Id.nullable(),
    attempts: z.number().int().nonnegative(),
    last_error: z.string(),
    status: DeadLetterStatusSchema,
    first_failed_at: Timestamp,
    dead_at: Timestamp,
    resolved_at: Timestamp.nullable(),
  })
  .meta({
    id: 'DeadLetter',
    description:
      'An event that one consumer kept failing and gave up on, while the consumer went on with the next ones. The relay replays it once by itself 5 minutes on; after that the operator replays or discards it.',
  });

const DeadLetterParams = z.object({
  consumer: ConsumerName.meta({ param: { name: 'consumer', in: 'path' } }),
  event_id: z.uuid().meta({ param: { name: 'event_id', in: 'path' } }),
});

export const listDeadLetters = defineRoute(
  { group: 'ops.jobs' },
  {
    method: 'get',
    path: '/v1/ops/jobs/dead-letters',
    operationId: 'listDeadLetters',
    tags,
    summary: 'Events a consumer gave up on, oldest first',
    request: {
      query: z.object({
        status: DeadLetterStatusSchema.optional().meta({ description: 'Leave out for those still dead.' }),
        consumer: ConsumerName.optional(),
        limit: z.coerce.number().int().min(1).max(500).optional().meta({ description: '100 when left out.' }),
      }),
    },
    responses: {
      200: jsonResponse(
        z.object({ items: z.array(DeadLetterSchema) }).meta({ id: 'DeadLetters' }),
        'The dead letters.',
      ),
    },
  },
);

export const replayDeadLetter = defineRoute(
  { group: 'ops.jobs' },
  {
    method: 'post',
    path: '/v1/ops/jobs/dead-letters/{consumer}/{event_id}/replay',
    operationId: 'replayDeadLetter',
    tags,
    summary: 'Give an event to its consumer once more',
    description:
      'Queues the replay now. A consumer that has since applied a newer version of the same record skips it. If it fails again it stays dead, with the new error.',
    request: { params: DeadLetterParams },
    responses: { 202: jsonResponse(AcceptedSchema, 'The replay is queued.') },
  },
);

export const discardDeadLetter = defineRoute(
  { group: 'ops.jobs' },
  {
    method: 'post',
    path: '/v1/ops/jobs/dead-letters/{consumer}/{event_id}/discard',
    operationId: 'discardDeadLetter',
    tags,
    summary: 'Give up on an event for good',
    description: 'The consumer never applies it. Its record and the event stay until the usual clean-up.',
    request: { params: DeadLetterParams },
    responses: { 200: jsonResponse(DeadLetterSchema, 'The dead letter, now discarded.') },
  },
);

// Calls ------------------------------------------------------------------------------------------

export const OpsCallSchema = CallSchema.extend({ org_id: Id }).meta({ id: 'OpsCall' });

export const listOpsCalls = defineRoute(
  { group: 'ops.calls' },
  {
    method: 'get',
    path: '/v1/ops/calls',
    operationId: 'listOpsCalls',
    tags,
    summary: 'Live and recent calls across organizations',
    request: {
      query: PageQuerySchema.extend({
        org: Id.optional(),
        status: z.enum(['ringing', 'in_progress', 'ended', 'failed']).optional(),
        route: z.string().max(64).optional(),
      }),
    },
    responses: { 200: jsonResponse(pageSchema(OpsCallSchema, 'OpsCall'), 'A page of calls.') },
  },
);

export const hangUpOpsCall = defineRoute(
  { group: 'ops.calls' },
  {
    method: 'post',
    path: '/v1/ops/calls/{id}/hangup',
    operationId: 'hangUpOpsCall',
    tags,
    summary: 'End a live call',
    request: {
      params: IdParams,
      body: { content: { 'application/json': { schema: OrgActionSchema } }, required: true },
    },
    responses: { 202: jsonResponse(AcceptedSchema, 'The hang-up is queued.') },
  },
);

// Do-not-call and DNCL ---------------------------------------------------------------------------

export const DnclScrubSchema = z
  .object({
    id: Id,
    status: z.enum(['running', 'done', 'failed']),
    numbers_checked: z.number().int().nonnegative(),
    numbers_listed: z.number().int().nonnegative(),
    started_at: Timestamp,
    ended_at: Timestamp.nullable(),
  })
  .meta({ id: 'DnclScrub' });

export const listDnclScrubs = defineRoute(
  { group: 'ops.dncl' },
  {
    method: 'get',
    path: '/v1/ops/dncl/scrubs',
    operationId: 'listDnclScrubs',
    tags,
    summary: 'National do-not-call list scrubs',
    request: { query: PageQuerySchema },
    responses: { 200: jsonResponse(pageSchema(DnclScrubSchema, 'DnclScrub'), 'A page of scrubs.') },
  },
);

export const refreshDncl = defineRoute(
  { group: 'ops.dncl' },
  {
    method: 'post',
    path: '/v1/ops/dncl/refresh',
    operationId: 'refreshDncl',
    tags,
    summary: 'Scrub the numbers due against the national list now',
    responses: { 202: jsonResponse(DnclScrubSchema, 'The scrub, running.') },
  },
);

// Audit ------------------------------------------------------------------------------------------

export const OpsAuditEntrySchema = AuditEntrySchema.extend({ org_id: Id.nullable() }).meta({ id: 'OpsAuditEntry' });

export const listOpsAudit = defineRoute(
  { group: 'ops.audit' },
  {
    method: 'get',
    path: '/v1/ops/audit',
    operationId: 'listOpsAudit',
    tags,
    summary: 'The audit log across organizations',
    request: { query: PageQuerySchema.extend({ actor: Id.optional(), org: Id.optional() }) },
    responses: { 200: jsonResponse(pageSchema(OpsAuditEntrySchema, 'OpsAuditEntry'), 'A page of entries.') },
  },
);

// Health (13.4) ----------------------------------------------------------------------------------

export const HealthSchema = z
  .object({
    copies: z.array(
      z.object({
        id: z.string(),
        role: z.enum(['edge', 'runner', 'parser', 'chat']),
        runtime: z.enum(['bun', 'node']),
        version: z.string(),
        started_at: Timestamp,
        last_seen_at: Timestamp,
      }),
    ),
    leases: z.object({ held: z.number().int().nonnegative(), lapsed: z.number().int().nonnegative() }),
    queue_depth: z
      .record(z.string(), z.number().int().nonnegative())
      .meta({ description: 'Waiting jobs, by job name.' }),
  })
  .meta({ id: 'Health' });

export const ProbesSchema = z
  .object({
    results: z.array(
      z.object({
        engine: z.string(),
        carrier: z.string(),
        ok: z.boolean(),
        failure: z.string().nullable().meta({
          description:
            'The first check the probe call failed, as a code (modules/ops/observability QUESTIONS.md); null when it passed.',
        }),
        latency_ms: z.number().int().nonnegative().nullable(),
        at: Timestamp,
      }),
    ),
  })
  .meta({ id: 'Probes' });

export const SlosSchema = z
  .object({
    slos: z.array(
      z.object({
        name: z.string(),
        target: z.number(),
        actual: z.number().nullable(),
        error_budget_remaining: z
          .number()
          .nullable()
          .meta({ description: "The share of this month's error budget left, 0 to 1." }),
      }),
    ),
  })
  .meta({ id: 'Slos' });

export const getOpsHealth = defineRoute(
  { group: 'ops.health' },
  {
    method: 'get',
    path: '/v1/ops/health',
    operationId: 'getOpsHealth',
    tags,
    summary: 'Copies, leases, queue depth and versions',
    responses: { 200: jsonResponse(HealthSchema, "The platform's health.") },
  },
);

export const getOpsProbes = defineRoute(
  { group: 'ops.health' },
  {
    method: 'get',
    path: '/v1/ops/probes',
    operationId: 'getOpsProbes',
    tags,
    summary: 'Synthetic call results per engine and carrier',
    responses: { 200: jsonResponse(ProbesSchema, 'The latest probe results.') },
  },
);

export const getOpsSlos = defineRoute(
  { group: 'ops.health' },
  {
    method: 'get',
    path: '/v1/ops/slos',
    operationId: 'getOpsSlos',
    tags,
    summary: 'SLOs and error budget',
    responses: { 200: jsonResponse(SlosSchema, 'The SLOs.') },
  },
);

export const streamOpsEvents = defineRoute(
  { group: 'ops.events' },
  {
    method: 'get',
    path: '/v1/ops/events/stream',
    operationId: 'streamOpsEvents',
    tags,
    summary: 'Live events of every organization, plus vendor, job and credential events',
    request: { headers: EventStreamHeadersSchema },
    responses: { 200: eventStreamResponse },
  },
);

export const OPS_PLATFORM_ROUTES = [
  listOpsOrgs,
  enableOpsOrg,
  getOpsOrg,
  patchOpsOrg,
  suspendOpsOrg,
  resumeOpsOrg,
  listVendors,
  failoverVendor,
  switchBackVendor,
  prepareVendor,
  getSearchIndex,
  resyncSearchIndex,
  testOutboundRoute,
  startDrill,
  getDrill,
  listOpsCredentials,
  recheckOpsCredential,
  getOpsUsage,
  listJobs,
  retryJob,
  cancelJob,
  listDeadLetters,
  replayDeadLetter,
  discardDeadLetter,
  listOpsCalls,
  hangUpOpsCall,
  listDnclScrubs,
  refreshDncl,
  listOpsAudit,
  getOpsHealth,
  getOpsProbes,
  getOpsSlos,
  streamOpsEvents,
] as const;
