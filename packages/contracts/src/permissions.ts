// The `voice.*` permissions and the scope each route group needs (10.4 "Scopes", 10.8, 10.9
// "Permissions", 12, 14.6, 14.9). Kit roles grant the permissions and the kit's token carries them in
// its `scope` claim (tokens.ts). Every /v1 and /v1/ops route declares its group, and the API checks
// the group's rule on each request (10.8: "Every route has auth middleware with a declared scope").
//
// 10.4 and 14.9 name some rules; the rest are derived from the keys' names, taking the most
// restrictive sensible reading. Each derivation is listed in F3's answer for QUESTIONS.md. Yuri decided
// three of them on 8 December 2026: the key `voice.calls.manage` (review item 54); what
// `DR-Act-As` may do in outbound and webhooks (item 45); and where the operator keys count (item 52).

import { z } from 'zod';
import type { UploadKind } from './documents.ts';
import type { Dependency } from './vendors/dependency.ts';

// The catalog -------------------------------------------------------------------------------------

/**
 * 10.9 "Permissions": the `voice.*` keys in the kit's permission catalog. `voice.calls.manage` handles
 * what calls leave behind (Yuri, 8 December 2026, review item 54). `voice.enrolments.manage` is for
 * another product's own server, such as AlloPages (docs/design/billing-design.md, section 1; QUESTIONS.md
 * Q285).
 */
export const VOICE_PERMISSIONS = [
  'voice.calls.read',
  'voice.calls.manage',
  'voice.agents.manage',
  'voice.knowledge.manage',
  'voice.outbound.manage',
  'voice.credentials.manage',
  'voice.billing.read',
  'voice.billing.manage',
  'voice.enrolments.manage',
  'voice.ops.read',
  'voice.ops.manage',
] as const;
export const VoicePermissionSchema = z.enum(VOICE_PERMISSIONS);
export type VoicePermission = z.infer<typeof VoicePermissionSchema>;

/**
 * 10.4 "Scopes": the two operator keys, which open `/v1/ops` and `DR-Act-As` for every organization.
 * They count only on a token for the operator's own organization (`operatorPermissionsAllowed`).
 */
export const OPERATOR_PERMISSIONS = [
  'voice.ops.read',
  'voice.ops.manage',
] as const satisfies readonly VoicePermission[];

/** The most characters a permission description has, so the kit's catalog shows it whole. */
export const VOICE_PERMISSION_DESCRIPTION_MAX_LENGTH = 200;

/**
 * One line each, as the kit's permission catalog shows them (10.9; W1-KIT translates them). Each
 * says what `ROUTE_SCOPES` lets the permission do. Where a write needs two keys together, each of the
 * two descriptions names the other key, so nobody grants one and expects the whole action
 * (test/permissions-descriptions.test.ts checks this against `ROUTE_SCOPES`).
 */
export const VOICE_PERMISSION_DESCRIPTIONS: Readonly<Record<VoicePermission, string>> = {
  'voice.calls.read':
    'Read calls, transcripts, recordings, messages and appointments. With voice.agents.manage, also delete calls and appointments for good',
  'voice.calls.manage':
    'Handle calls: read them, update messages, create and change appointments, archive calls. Turning on a reminder call also needs voice.outbound.manage',
  'voice.agents.manage':
    'Configure agents, their facts and greetings. Also needs voice.billing.manage to buy or release numbers, voice.outbound.manage to change Voice settings, and voice.calls.read to delete call records',
  'voice.knowledge.manage': 'Upload, read, reprocess and delete knowledge documents, and search them',
  'voice.outbound.manage':
    'Run outbound calling: contacts, consents, do-not-call, call tasks and campaigns. Changing Voice settings also needs voice.agents.manage, and a reminder call voice.calls.manage',
  'voice.credentials.manage': "Manage the organization's own vendor keys and its webhooks, and read its audit log",
  'voice.billing.read': 'See plans, the billing account, usage, invoices and billing history',
  'voice.billing.manage':
    'Buy, change or cancel a plan, set the overage cap and open the billing portal. Buying numbers also needs voice.agents.manage; operator billing changes also need voice.ops.manage',
  'voice.enrolments.manage':
    "For another DevResponse product's own server only: open the account of a business that product verified. It counts only in an organization Voice is set up to trust",
  'voice.ops.read':
    "Operator, in the DevResponse organization only: read every organization and the platform's vendors, jobs and health; act as an organization read-only",
  'voice.ops.manage':
    'Operator, in the DevResponse organization only: manage organizations, vendors, drills and jobs, and act as an organization. Billing changes also need voice.billing.manage',
};

// Rules -------------------------------------------------------------------------------------------

/**
 * What a request needs from the kit token (10.4 "Scopes"):
 * - `token`: a valid token and no permission (only `/v1/me` and the OpenAPI document)
 * - `any`: at least one of the permissions
 * - `all`: every one of the permissions
 * A rule with no permissions is never met, so a mistake fails closed.
 */
export type ScopeRule =
  | { readonly kind: 'token' }
  | { readonly kind: 'any'; readonly permissions: readonly VoicePermission[] }
  | { readonly kind: 'all'; readonly permissions: readonly VoicePermission[] };

/**
 * What the `DR-Act-As` header may do in a route group (10.4 "Act as an organization"):
 * - `read_write`: `voice.ops.manage` acts, `voice.ops.read` reads only; a write whose own rule needs
 *   `voice.billing.manage` needs it from the operator too (14.9)
 * - `listed_writes`: reads as above; `voice.ops.manage` writes only on the endpoints `ACT_AS_WRITES`
 *   lists for the group, and every other write is refused. Outbound uses it: acting for an
 *   organization, DevResponse staff see everything but only stop or restrict calling, because every
 *   call must start from the organization's own action (Yuri, 8 December 2026, review item 45)
 * - `read_only`: reads as above; every write is refused
 * - `refused`: the header is refused, whatever the token holds
 */
export type ActAsPolicy = 'read_write' | 'listed_writes' | 'read_only' | 'refused';

/** One route group: a resource row of 10.4 or 14.6 and the rules its endpoints need. */
export interface RouteGroupScope {
  /** `v1` serves one organization; `ops` serves the operator across organizations (10.4). */
  readonly api: 'v1' | 'ops';
  /**
   * The path templates the group covers, matched segment by segment as prefixes; `{name}` stands for
   * any one segment. The longest matching template decides (`routeGroupForPath`).
   */
  readonly paths: readonly string[];
  /** What GET and HEAD need; null when the group has no read endpoint. */
  readonly read: ScopeRule | null;
  /** What POST, PUT, PATCH and DELETE need; null when the group has no write endpoint. */
  readonly write: ScopeRule | null;
  /**
   * What DELETE needs where it differs from `write`: deleting a call or an appointment for good
   * (review item 54). Absent: DELETE needs `write`.
   */
  readonly delete?: ScopeRule;
  /** What PATCH needs where it differs from `write`: naming the agent that answers a number is free. */
  readonly patch?: ScopeRule;
  readonly actAs: ActAsPolicy;
}

const TOKEN: ScopeRule = { kind: 'token' };

function anyOf(...permissions: VoicePermission[]): ScopeRule {
  return { kind: 'any', permissions };
}

function allOf(...permissions: VoicePermission[]): ScopeRule {
  return { kind: 'all', permissions };
}

/** Calls and what they leave behind; `voice.calls.manage` holders see what they handle. */
const CALLS_READ = anyOf('voice.calls.read', 'voice.calls.manage');
/** Review item 54: marking messages, creating and changing appointments, archiving calls. */
const CALL_OUTPUTS_WRITE = anyOf('voice.calls.manage');
/** Review item 54: deleting a call or an appointment for good keeps the stricter pair it always had. */
const CALL_OUTPUTS_DELETE = allOf('voice.calls.read', 'voice.agents.manage');
const AGENTS = anyOf('voice.agents.manage');
const KNOWLEDGE = anyOf('voice.knowledge.manage');
const OUTBOUND = anyOf('voice.outbound.manage');
/**
 * Call tasks are read by the staff who read messages too, so they see the callbacks held for them
 * (Yuri, 9 December 2026; modules/calls/tasks QUESTIONS.md Q5).
 */
const CALL_TASKS_READ = anyOf('voice.outbound.manage', 'voice.calls.read', 'voice.calls.manage');
const CREDENTIALS = anyOf('voice.credentials.manage');
/** BL-2: `voice.billing.read` sees billing; `voice.billing.manage` holders see what they change. */
const BILLING_READ = anyOf('voice.billing.read', 'voice.billing.manage');
/** BL-2, 14.9: "Only `voice.billing.manage` changes billing". */
const BILLING_MANAGE = anyOf('voice.billing.manage');
/** A product's own server (docs/design/billing-design.md, section 1; `productOrgAllowed`). */
const ENROLMENTS = anyOf('voice.enrolments.manage');
/** 10.4 "Scopes": "`/v1/ops` needs `voice.ops.read` or `voice.ops.manage`". */
const OPS_READ = anyOf('voice.ops.read', 'voice.ops.manage');
const OPS_MANAGE = anyOf('voice.ops.manage');
/** 10.4 with 14.9: an operator's billing change needs `voice.billing.manage` too. */
const OPS_BILLING_MANAGE = allOf('voice.ops.manage', 'voice.billing.manage');

/** 10.4 "Act as an organization": `voice.ops.read` reads only, `voice.ops.manage` acts. */
const ACT_AS_READ = OPS_READ;
const ACT_AS_WRITE = OPS_MANAGE;
/** 14.9 "Only `voice.billing.manage` changes billing", whoever acts. */
const ACT_AS_BILLING_WRITE = OPS_BILLING_MANAGE;

/** Every route group of 10.4 and 14.6, `/v1` first, then `/v1/ops`. */
export const ROUTE_GROUPS = [
  'me',
  'openapi',
  'org',
  'enrolments',
  'agents',
  'facts',
  'uploads',
  'knowledge',
  'deletions',
  'events',
  'numbers',
  'credentials',
  'contacts',
  'consents',
  'do_not_call',
  'calls',
  'call_tasks',
  'code_messages',
  'campaigns',
  'appointments',
  'messages',
  'sms',
  'inbox',
  'chat.widgets',
  'chat.channels',
  'chat.conversations',
  'chat.usage',
  'qr',
  'email.mailboxes',
  'email.threads',
  'dashboard',
  'usage',
  'billing.plans',
  'billing.account',
  'billing.entitlements',
  'billing.checkout',
  'billing.portal',
  'billing.history',
  'webhooks',
  'audit',
  'ops.orgs',
  'ops.vendors',
  'ops.search_index',
  'ops.routes',
  'ops.credentials',
  'ops.usage',
  'ops.chat',
  'ops.qr',
  'ops.jobs',
  'ops.calls',
  'ops.dncl',
  'ops.audit',
  'ops.health',
  'ops.events',
  'ops.billing.catalog',
  'ops.billing.accounts',
  'ops.billing.promos',
  'ops.billing.margins',
  'ops.billing.checks',
  'ops.billing.provider',
] as const;
export type RouteGroup = (typeof ROUTE_GROUPS)[number];

/** The scope of every route group (10.4, 14.6). */
export const ROUTE_SCOPES: Readonly<Record<RouteGroup, RouteGroupScope>> = {
  // /v1 (10.4) ------------------------------------------------------------------------------------
  /** `GET /v1/me`: any valid token (10.4 "Me"). */
  me: { api: 'v1', paths: ['/v1/me'], read: TOKEN, write: null, actAs: 'read_only' },
  /** `GET /v1/openapi.json` (10.4 "Schema"): a valid token, like `/v1/me`. */
  openapi: { api: 'v1', paths: ['/v1/openapi.json'], read: TOKEN, write: null, actAs: 'read_only' },
  /**
   * `GET/PATCH /v1/org` (10.4 "Organization"): the agent's settings (backup number, safety-net mode,
   * retention) and the outbound ones (window, caps, voicemail, route order, auto-callback), so a change
   * needs both managers' keys. With `DR-Act-As` the handler refuses a change to an outbound setting:
   * an operator stops an organization's outbound calling through `/v1/ops/orgs` (review item 45;
   * QUESTIONS.md Q242).
   */
  org: {
    api: 'v1',
    paths: ['/v1/org'],
    read: anyOf('voice.agents.manage', 'voice.outbound.manage'),
    write: allOf('voice.agents.manage', 'voice.outbound.manage'),
    actAs: 'read_write',
  },
  /**
   * The two paths that name another organization than the token's: a product's own server says which
   * business it verified, and takes credits from that business's account for its own AI work
   * (docs/design/billing-design.md, section 10 "API"; QUESTIONS.md Q285, Q287). The handlers also check
   * `productOrgAllowed`.
   */
  enrolments: {
    api: 'v1',
    paths: ['/v1/orgs/{id}/enrolment', '/v1/billing/holds'],
    read: ENROLMENTS,
    write: ENROLMENTS,
    actAs: 'refused',
  },
  /** 10.4 "Agents". */
  agents: { api: 'v1', paths: ['/v1/agents'], read: AGENTS, write: AGENTS, actAs: 'read_write' },
  /**
   * 10.4 "Facts", what agents answer from (IN-2), and "Staff and availability", what they book from
   * (IN-3; briefs QUESTIONS.md Q17).
   */
  facts: {
    api: 'v1',
    paths: ['/v1/hours', '/v1/closures', '/v1/services', '/v1/faqs', '/v1/staff', '/v1/availability-rules'],
    read: AGENTS,
    write: AGENTS,
    actAs: 'read_write',
  },
  /** 10.4 "Uploads", 10.9 "Signed uploads": either manager; the kind then needs its own key (`UPLOAD_KIND_PERMISSIONS`). */
  uploads: {
    api: 'v1',
    paths: ['/v1/uploads'],
    read: null,
    write: anyOf('voice.agents.manage', 'voice.knowledge.manage'),
    actAs: 'read_write',
  },
  /** 10.4 "Knowledge", including `POST /v1/knowledge/search`; 8 names `voice.knowledge.manage`. */
  knowledge: { api: 'v1', paths: ['/v1/knowledge'], read: KNOWLEDGE, write: KNOWLEDGE, actAs: 'read_write' },
  /** 10.4 "Deletions": the evidence of a knowledge document's deletion (7.7). */
  deletions: { api: 'v1', paths: ['/v1/deletions'], read: KNOWLEDGE, write: null, actAs: 'read_write' },
  /**
   * `GET /v1/events/stream` (10.9): any key that reads something. Each event is then sent only when
   * the token may read its object's group (12 "Events stream"; `streamEventRouteGroup`).
   */
  events: {
    api: 'v1',
    paths: ['/v1/events'],
    read: anyOf(
      'voice.calls.read',
      'voice.calls.manage',
      'voice.agents.manage',
      'voice.knowledge.manage',
      'voice.outbound.manage',
      'voice.credentials.manage',
      'voice.billing.read',
      'voice.billing.manage',
    ),
    write: null,
    actAs: 'read_write',
  },
  /**
   * 10.4 "Numbers": a number past the plan's allowance is billed (14.3), so buying needs billing too.
   * Naming the agent that answers a number costs nothing, so that takes the agents' permission alone.
   */
  numbers: {
    api: 'v1',
    paths: ['/v1/numbers'],
    read: AGENTS,
    write: allOf('voice.agents.manage', 'voice.billing.manage'),
    patch: AGENTS,
    actAs: 'read_write',
  },
  /** 10.4 "Credentials": "Only holders of `voice.credentials.manage`" (7.5 "Access"; 12), so never by act-as. */
  credentials: { api: 'v1', paths: ['/v1/credentials'], read: CREDENTIALS, write: CREDENTIALS, actAs: 'refused' },
  /**
   * 10.4 "Contacts": the people outbound calls go to (11.2 step 2), with their blocks and the keypad PIN
   * callers verify with (IN-5). Acting for the organization, an operator may add or correct a contact
   * (setting or removing its PIN is a correction) and block one, never unblock or delete one
   * (`ACT_AS_WRITES`; review item 45).
   */
  contacts: { api: 'v1', paths: ['/v1/contacts'], read: OUTBOUND, write: OUTBOUND, actAs: 'listed_writes' },
  /** 10.4 "Consents" (L-1). Only the organization's own people record consent (review item 45). */
  consents: {
    api: 'v1',
    paths: ['/v1/consents', '/v1/contacts/{id}/consents'],
    read: OUTBOUND,
    write: OUTBOUND,
    actAs: 'read_only',
  },
  /** 10.4 "Do-not-call" (L-2). Acting, an operator may add an entry, never remove one (review item 45). */
  do_not_call: { api: 'v1', paths: ['/v1/do-not-call'], read: OUTBOUND, write: OUTBOUND, actAs: 'listed_writes' },
  /**
   * 10.4 "Calls": reading is `voice.calls.read` or `voice.calls.manage`; archiving is
   * `voice.calls.manage`; deleting a call for good needs `voice.calls.read` and `voice.agents.manage`
   * (review item 54).
   */
  calls: {
    api: 'v1',
    paths: ['/v1/calls'],
    read: CALLS_READ,
    write: CALL_OUTPUTS_WRITE,
    delete: CALL_OUTPUTS_DELETE,
    actAs: 'read_write',
  },
  /**
   * 10.4 "Call tasks" (OUT-1). Reading them is `voice.outbound.manage`, `voice.calls.read` or
   * `voice.calls.manage`, so the staff who read messages see the callbacks held for them; making and
   * cancelling one is `voice.outbound.manage` (Yuri, 9 December 2026). Acting, an operator may only
   * cancel a task (review item 45).
   */
  call_tasks: {
    api: 'v1',
    paths: ['/v1/call-tasks'],
    read: CALL_TASKS_READ,
    write: OUTBOUND,
    actAs: 'listed_writes',
  },
  /**
   * One-time codes sent for a system outside Voice (QUESTIONS.md Q280). Each reaches a person's phone, so
   * it is `voice.outbound.manage`, and an operator acting for an organization only reads them.
   */
  code_messages: { api: 'v1', paths: ['/v1/code-messages'], read: OUTBOUND, write: OUTBOUND, actAs: 'read_only' },
  /** 10.4 "Campaigns" (OUT-3). Acting, an operator may only pause or cancel one (review item 45). */
  campaigns: { api: 'v1', paths: ['/v1/campaigns'], read: OUTBOUND, write: OUTBOUND, actAs: 'listed_writes' },
  /**
   * 10.4 "Appointments": booked by agents on calls (IN-3). Creating and changing one is
   * `voice.calls.manage`, deleting one for good needs `voice.calls.read` and `voice.agents.manage`
   * (review item 54), and setting `reminder_call` also needs `voice.outbound.manage`
   * (`APPOINTMENT_FIELD_EXTRA_PERMISSIONS`).
   */
  appointments: {
    api: 'v1',
    paths: ['/v1/appointments'],
    read: CALLS_READ,
    write: CALL_OUTPUTS_WRITE,
    delete: CALL_OUTPUTS_DELETE,
    actAs: 'read_write',
  },
  /** 10.4 "Messages": taken by agents on calls (IN-3); updating one is `voice.calls.manage` (review item 54). */
  messages: { api: 'v1', paths: ['/v1/messages'], read: CALLS_READ, write: CALL_OUTPUTS_WRITE, actAs: 'read_write' },
  /** Text threads and their messages (W2-SMS): what texts leave behind, read like calls and messages. */
  sms: { api: 'v1', paths: ['/v1/sms'], read: CALLS_READ, write: null, actAs: 'read_only' },
  /**
   * The unified inbox (db/README.md, "The inbox"): every channel's conversations in one list, read with
   * the keys that read calls and messages; the team's work on them (status, assignee, snooze, labels,
   * notes, replies, saved views) is `voice.calls.manage`, like marking a message handled.
   */
  inbox: { api: 'v1', paths: ['/v1/inbox'], read: CALLS_READ, write: CALL_OUTPUTS_WRITE, actAs: 'read_write' },
  /** 21.4 "Chat widgets": how an agent answers on a website, so the key that configures agents. */
  'chat.widgets': { api: 'v1', paths: ['/v1/chat/widgets'], read: AGENTS, write: AGENTS, actAs: 'read_write' },
  /** 21.7 step 4: an organization's accounts in messaging apps, whose keys are secrets as credentials are (QUESTIONS.md Q277). */
  'chat.channels': {
    api: 'v1',
    paths: ['/v1/chat/channels'],
    read: anyOf('voice.agents.manage', 'voice.credentials.manage'),
    write: CREDENTIALS,
    actAs: 'read_only',
  },
  /** 21.4 "Chat conversations": what chats leave behind, with the rules of calls (review item 54). */
  'chat.conversations': {
    api: 'v1',
    paths: ['/v1/chat/conversations'],
    read: CALLS_READ,
    write: CALL_OUTPUTS_WRITE,
    delete: CALL_OUTPUTS_DELETE,
    actAs: 'read_write',
  },
  /** 21.4 "Chat allowance": for whoever sets the widgets up, and whoever sees billing. */
  'chat.usage': {
    api: 'v1',
    paths: ['/v1/chat/usage'],
    read: anyOf('voice.agents.manage', 'voice.billing.read', 'voice.billing.manage'),
    write: null,
    actAs: 'read_only',
  },
  /** 22.3 "QR codes": what the organization puts in front of its customers, with the key that sets up its chat windows. */
  qr: { api: 'v1', paths: ['/v1/qr'], read: AGENTS, write: AGENTS, actAs: 'read_write' },
  /**
   * The email channel's mailboxes (modules/email/service): the addresses an organization writes to its
   * contacts from and receives their mail at. They configure how the organization answers, as a
   * widget does, so the key that configures agents.
   */
  'email.mailboxes': { api: 'v1', paths: ['/v1/email/mailboxes'], read: AGENTS, write: AGENTS, actAs: 'read_write' },
  /** The email channel's threads and their mails: what contacts wrote, with the rules of calls' records. */
  'email.threads': {
    api: 'v1',
    paths: ['/v1/email/threads', '/v1/email/messages'],
    read: CALLS_READ,
    write: null,
    actAs: 'read_write',
  },
  /**
   * 10.4 "Dashboard" (NF-21): totals of what other groups list. Any key that reads one of those opens it,
   * and the handler answers only the sections whose own group the token may read (`isRequestAllowed`).
   */
  dashboard: {
    api: 'v1',
    paths: ['/v1/dashboard'],
    read: anyOf(
      'voice.calls.read',
      'voice.calls.manage',
      'voice.outbound.manage',
      'voice.agents.manage',
      'voice.knowledge.manage',
    ),
    write: null,
    actAs: 'read_only',
  },
  /** 10.4 "Usage": "`voice.billing.read` can see plans, usage and invoices" (BL-2). */
  usage: { api: 'v1', paths: ['/v1/usage'], read: BILLING_READ, write: null, actAs: 'read_write' },
  // /v1/billing (14.6). Act-as reads billing but never changes it (BL-2, 14.9).
  'billing.plans': { api: 'v1', paths: ['/v1/billing/plans'], read: BILLING_READ, write: null, actAs: 'read_only' },
  'billing.account': {
    api: 'v1',
    paths: ['/v1/billing/account', '/v1/billing/credits'],
    read: BILLING_READ,
    write: null,
    actAs: 'read_only',
  },
  /**
   * What the organization's tier has, for every member: a screen, an assistant and AlloPages must be able
   * to say why something is locked (docs/design/billing-design.md, section 10 "API"). It shows no money.
   */
  'billing.entitlements': {
    api: 'v1',
    paths: ['/v1/billing/entitlements'],
    read: TOKEN,
    write: null,
    actAs: 'read_only',
  },
  'billing.checkout': {
    api: 'v1',
    paths: [
      '/v1/billing/checkout',
      '/v1/billing/orders/{id}',
      '/v1/billing/change-plan',
      '/v1/billing/extra-numbers',
      '/v1/billing/cancel',
      '/v1/billing/trial',
      '/v1/billing/promo-codes',
      '/v1/billing/auto-top-up',
    ],
    read: BILLING_READ,
    write: BILLING_MANAGE,
    actAs: 'read_only',
  },
  /** The provider's portal changes cards and cancels plans (14.6). */
  'billing.portal': { api: 'v1', paths: ['/v1/billing/portal'], read: null, write: BILLING_MANAGE, actAs: 'read_only' },
  'billing.history': {
    api: 'v1',
    paths: ['/v1/billing/cycles', '/v1/billing/invoices', '/v1/billing/ledger'],
    read: BILLING_READ,
    write: null,
    actAs: 'read_only',
  },
  /**
   * 10.4 "Webhooks": each endpoint holds a signing secret and can receive every event (10.5). Acting,
   * an operator only reads them, so nobody can point a customer's notifications elsewhere (review item 45).
   */
  webhooks: { api: 'v1', paths: ['/v1/webhooks'], read: CREDENTIALS, write: CREDENTIALS, actAs: 'read_only' },
  /** 10.4 "Audit": the organization's own entries, operator access included (12 "Operator access"). */
  audit: { api: 'v1', paths: ['/v1/audit'], read: CREDENTIALS, write: null, actAs: 'read_write' },

  // /v1/ops (10.4, 14.6): voice.ops.* only, and never with DR-Act-As --------------------------------
  /**
   * 10.4 "Organizations". A `PATCH /v1/ops/orgs/{id}` that changes allowances is a billing change, so its
   * handler also needs `voice.billing.manage` (14.9; `OPS_ORG_CHANGE_EXTRA_PERMISSIONS`), as
   * `PUT /v1/ops/billing/accounts/{org}/managed` does.
   */
  'ops.orgs': { api: 'ops', paths: ['/v1/ops/orgs'], read: OPS_READ, write: OPS_MANAGE, actAs: 'refused' },
  /** Switching `payments` also needs `voice.billing.manage` (`VENDOR_SWITCH_EXTRA_PERMISSIONS`). */
  'ops.vendors': { api: 'ops', paths: ['/v1/ops/vendors'], read: OPS_READ, write: OPS_MANAGE, actAs: 'refused' },
  'ops.search_index': {
    api: 'ops',
    paths: ['/v1/ops/search-index'],
    read: OPS_READ,
    write: OPS_MANAGE,
    actAs: 'refused',
  },
  /** 10.4 "Routes and drills". */
  'ops.routes': {
    api: 'ops',
    paths: ['/v1/ops/routes', '/v1/ops/drills'],
    read: OPS_READ,
    write: OPS_MANAGE,
    actAs: 'refused',
  },
  /** Status only, never secrets (10.4). */
  'ops.credentials': {
    api: 'ops',
    paths: ['/v1/ops/credentials'],
    read: OPS_READ,
    write: OPS_MANAGE,
    actAs: 'refused',
  },
  'ops.usage': { api: 'ops', paths: ['/v1/ops/usage'], read: OPS_READ, write: null, actAs: 'refused' },
  /** 21.4 "Operators": the free AI replies are an allowance, so a change is a billing change (14.9). */
  'ops.chat': { api: 'ops', paths: ['/v1/ops/chat'], read: OPS_READ, write: OPS_BILLING_MANAGE, actAs: 'refused' },
  /** 22.3: whose a printed code is, and blocking one that leads to a harmful page. */
  'ops.qr': { api: 'ops', paths: ['/v1/ops/qr'], read: OPS_READ, write: OPS_MANAGE, actAs: 'refused' },
  'ops.jobs': { api: 'ops', paths: ['/v1/ops/jobs'], read: OPS_READ, write: OPS_MANAGE, actAs: 'refused' },
  'ops.calls': { api: 'ops', paths: ['/v1/ops/calls'], read: OPS_READ, write: OPS_MANAGE, actAs: 'refused' },
  'ops.dncl': { api: 'ops', paths: ['/v1/ops/dncl'], read: OPS_READ, write: OPS_MANAGE, actAs: 'refused' },
  'ops.audit': { api: 'ops', paths: ['/v1/ops/audit'], read: OPS_READ, write: null, actAs: 'refused' },
  'ops.health': {
    api: 'ops',
    paths: ['/v1/ops/health', '/v1/ops/probes', '/v1/ops/slos'],
    read: OPS_READ,
    write: null,
    actAs: 'refused',
  },
  'ops.events': { api: 'ops', paths: ['/v1/ops/events'], read: OPS_READ, write: null, actAs: 'refused' },
  /** 14.6 "Catalog": `plan`, `apply` and `verify` are POSTs, so all three need the billing change rule. */
  'ops.billing.catalog': {
    api: 'ops',
    paths: ['/v1/ops/billing/catalog'],
    read: OPS_READ,
    write: OPS_BILLING_MANAGE,
    actAs: 'refused',
  },
  /**
   * 14.6 "Accounts": managed allowances and credits, the gifts that wait for a second operator, the orders
   * that wait for one, and refunds.
   */
  'ops.billing.accounts': {
    api: 'ops',
    paths: ['/v1/ops/billing/accounts', '/v1/ops/billing/gifts', '/v1/ops/billing/orders', '/v1/ops/billing/invoices'],
    read: OPS_READ,
    write: OPS_BILLING_MANAGE,
    actAs: 'refused',
  },
  'ops.billing.promos': {
    api: 'ops',
    paths: ['/v1/ops/billing/promo-campaigns'],
    read: OPS_READ,
    write: OPS_BILLING_MANAGE,
    actAs: 'refused',
  },
  'ops.billing.margins': {
    api: 'ops',
    paths: ['/v1/ops/billing/margins'],
    read: OPS_READ,
    write: null,
    actAs: 'refused',
  },
  /** The nightly check and what it found; accepting a finding lets automatic top-ups go on. */
  'ops.billing.checks': {
    api: 'ops',
    paths: ['/v1/ops/billing/checks', '/v1/ops/billing/findings'],
    read: OPS_READ,
    write: OPS_BILLING_MANAGE,
    actAs: 'refused',
  },
  'ops.billing.provider': {
    api: 'ops',
    paths: ['/v1/ops/billing/provider'],
    read: OPS_READ,
    write: OPS_BILLING_MANAGE,
    actAs: 'refused',
  },
};

/**
 * The key each upload kind needs on top of the `uploads` group's rule (10.9 "Signed uploads", step 2:
 * "The API checks the role, the kind's allowed types and size limit"; 8 `uploads.kind`).
 */
export const UPLOAD_KIND_PERMISSIONS: Readonly<Record<UploadKind, VoicePermission>> = {
  knowledge_document: 'voice.knowledge.manage',
  greeting: 'voice.agents.manage',
};

/**
 * What switching a dependency needs on top of `ops.vendors` (`POST /v1/ops/vendors/{dependency}/…`):
 * switching payments providers "uses the failover endpoints with dependency `payments`" (14.6), and
 * "Only `voice.billing.manage` changes billing" (14.9).
 */
export const VENDOR_SWITCH_EXTRA_PERMISSIONS: Readonly<Partial<Record<Dependency, VoicePermission>>> = {
  payments: 'voice.billing.manage',
};

/**
 * What setting a field of an appointment needs on top of the `appointments` group's write rule, which
 * the handler checks with `extraPermissionAllowed`: `reminder_call: true` creates an outbound call, so
 * it also needs `voice.outbound.manage` (10.4 "Appointments"; QUESTIONS.md Q48), and it is refused
 * with `DR-Act-As`, because an operator never starts a call for an organization (review item 45).
 */
export const APPOINTMENT_FIELD_EXTRA_PERMISSIONS = {
  reminder_call: 'voice.outbound.manage',
} as const satisfies Readonly<Record<string, VoicePermission>>;

/**
 * What a kind of change through `PATCH /v1/ops/orgs/{id}` needs on top of the `ops.orgs` group's write
 * rule, which the handler checks: changing allowances is a billing change, so it also needs
 * `voice.billing.manage`, as `PUT /v1/ops/billing/accounts/{org}/managed` does (10.4 "Organizations",
 * 14.9; QUESTIONS.md Q50).
 */
export const OPS_ORG_CHANGE_EXTRA_PERMISSIONS = {
  allowances: 'voice.billing.manage',
} as const satisfies Readonly<Record<string, VoicePermission>>;

/** 10.4: the header an operator sends to act as one organization on any `/v1` call. */
export const ACT_AS_HEADER = 'DR-Act-As';

/** One endpoint: a method and a path template from 10.4, with `{name}` for a segment. */
export interface RouteEndpoint {
  readonly method: RouteMethod;
  readonly path: string;
}

/**
 * The writes `DR-Act-As` may make in each `listed_writes` group, with `voice.ops.manage` (review item 45):
 * the ones that stop or restrict calling, and correcting the contact list. An operator acting for an
 * organization may add or correct a contact (its keypad PIN included) and block one, add a do-not-call
 * entry, cancel a call task,
 * and pause or cancel a campaign. Starting calls and campaigns, adding a campaign's contacts, recording
 * consent, removing a do-not-call entry, unblocking or deleting a contact (which would lift its block)
 * stay with the organization's own people. Every write not listed is refused.
 */
export const ACT_AS_WRITES: Readonly<Partial<Record<RouteGroup, readonly RouteEndpoint[]>>> = {
  contacts: [
    { method: 'POST', path: '/v1/contacts' },
    { method: 'PATCH', path: '/v1/contacts/{id}' },
    { method: 'POST', path: '/v1/contacts/{id}/block' },
    { method: 'PUT', path: '/v1/contacts/{id}/pin' },
    { method: 'DELETE', path: '/v1/contacts/{id}/pin' },
  ],
  do_not_call: [{ method: 'POST', path: '/v1/do-not-call' }],
  call_tasks: [{ method: 'POST', path: '/v1/call-tasks/{id}/cancel' }],
  campaigns: [
    { method: 'POST', path: '/v1/campaigns/{id}/pause' },
    { method: 'POST', path: '/v1/campaigns/{id}/cancel' },
  ],
};

// Checks -----------------------------------------------------------------------------------------

/** The HTTP methods /v1 routes use (10.4). */
export type RouteMethod = 'GET' | 'HEAD' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

/** GET and HEAD read; every other method writes, including POSTs that only compute, such as a search. */
export function isReadMethod(method: RouteMethod): boolean {
  return method === 'GET' || method === 'HEAD';
}

/** What else about a request changes the rule it must meet (10.4). */
export interface ScopeOptions {
  /** The request carries `DR-Act-As` (10.4). */
  actAs?: boolean;
  /**
   * The request's path, such as `/v1/call-tasks/task_1/cancel`, or the route's template, such as
   * `/v1/call-tasks/{id}/cancel`. A write with `DR-Act-As` in a `listed_writes` group needs it, to find
   * the endpoint in `ACT_AS_WRITES`; without it such a write is refused.
   */
  path?: string;
}

/** What a write needs: the group's rule for that method where it has one, else its `write` rule. */
function writeRule(scope: RouteGroupScope, method: RouteMethod): ScopeRule | null {
  if (method === 'DELETE' && scope.delete !== undefined) return scope.delete;
  if (method === 'PATCH' && scope.patch !== undefined) return scope.patch;
  return scope.write;
}

/**
 * The rule a request on a route group must meet, or null when it is refused whatever the token holds:
 * the group has no endpoint of that kind, or `DR-Act-As` may not do it there. DELETE and PATCH take the
 * group's `delete` and `patch` rules where it has them. With `actAs`, the operator's own `voice.ops.*` keys decide instead
 * of the organization-level ones (10.4), a write whose own rule needs `voice.billing.manage` needs it
 * from the operator too (14.9), and in a `listed_writes` group only the endpoints `ACT_AS_WRITES`
 * lists may be written, found by `options.path` (review item 45).
 */
export function requiredScope(method: RouteMethod, group: RouteGroup, options: ScopeOptions = {}): ScopeRule | null {
  const scope = ROUTE_SCOPES[group];
  const read = isReadMethod(method);
  const own = read ? scope.read : writeRule(scope, method);
  if (own === null) return null;
  if (options.actAs !== true) return own;
  if (scope.actAs === 'refused') return null;
  if (!read && scope.actAs === 'read_only') return null;
  if (read) return ACT_AS_READ;
  if (scope.actAs === 'listed_writes' && !actAsWriteListed(group, method, options.path)) return null;
  return own.kind !== 'token' && own.permissions.includes('voice.billing.manage') ? ACT_AS_BILLING_WRITE : ACT_AS_WRITE;
}

/** Whether a token's permissions meet a rule. A null rule, or one with no permissions, is never met. */
export function scopeSatisfies(granted: readonly VoicePermission[], rule: ScopeRule | null): boolean {
  if (rule === null) return false;
  switch (rule.kind) {
    case 'token':
      return true;
    case 'any':
      return rule.permissions.some((permission) => granted.includes(permission));
    case 'all':
      return rule.permissions.length > 0 && rule.permissions.every((permission) => granted.includes(permission));
  }
}

/** `requiredScope` and `scopeSatisfies` together. */
export function isRequestAllowed(
  granted: readonly VoicePermission[],
  method: RouteMethod,
  group: RouteGroup,
  options: ScopeOptions = {},
): boolean {
  return scopeSatisfies(granted, requiredScope(method, group, options));
}

/**
 * Whether a request meets an extra permission that a handler checks on top of its group's rule
 * (`UPLOAD_KIND_PERMISSIONS`, `APPOINTMENT_FIELD_EXTRA_PERMISSIONS`, `VENDOR_SWITCH_EXTRA_PERMISSIONS`,
 * `OPS_ORG_CHANGE_EXTRA_PERMISSIONS`). Without `DR-Act-As` the token must hold it. With the header,
 * the operator's `voice.ops.manage` stands in for an organization key (10.4), except that
 * `voice.billing.manage` is needed as well (14.9) and `voice.outbound.manage` is never met: an
 * operator doesn't start calls for an organization (review item 45).
 */
export function extraPermissionAllowed(
  granted: readonly VoicePermission[],
  extra: VoicePermission,
  options: ScopeOptions = {},
): boolean {
  if (options.actAs !== true) return granted.includes(extra);
  if (extra === 'voice.outbound.manage') return false;
  if (!granted.includes('voice.ops.manage')) return false;
  return extra === 'voice.billing.manage' ? granted.includes('voice.billing.manage') : true;
}

/** Whether these permissions include an operator key (`OPERATOR_PERMISSIONS`). */
export function holdsOperatorPermission(permissions: readonly VoicePermission[]): boolean {
  return OPERATOR_PERMISSIONS.some((permission) => permissions.includes(permission));
}

/**
 * Whether a token for organization `orgId` may carry operator keys: only when it is for the
 * operator's own organization, DevResponse's, whose kit ID Voice is configured with (10.4; QUESTIONS.md,
 * "Who may hold the operator permissions"). With no operator organization configured (null or empty)
 * no token may, so a missing setting fails closed. `kitCallerFromClaims` refuses a token that breaks
 * this rule, so the permissions a route checks never hold an operator key from another organization.
 */
export function operatorPermissionsAllowed(orgId: string, operatorOrgId: string | null): boolean {
  return operatorOrgId !== null && operatorOrgId !== '' && orgId === operatorOrgId;
}

/**
 * Whether a token for organization `orgId` may enrol businesses: only when that is the organization of a
 * product Voice is configured to trust, such as AlloPages (QUESTIONS.md Q285). Elsewhere the permission
 * opens nothing, whoever granted it; with none configured, no token may.
 */
export function productOrgAllowed(orgId: string, productOrgIds: readonly string[]): boolean {
  return productOrgIds.includes(orgId);
}

interface ParsedTemplate {
  group: RouteGroup;
  segments: string[];
}

const TEMPLATES: readonly ParsedTemplate[] = ROUTE_GROUPS.flatMap((group) =>
  ROUTE_SCOPES[group].paths.map((path) => ({ group, segments: path.split('/') })),
);

function isParameter(segment: string): boolean {
  return segment.startsWith('{') && segment.endsWith('}');
}

/**
 * `value` without its trailing slashes. A loop rather than a regular expression: `/\/+$/` backtracks
 * on a long run of slashes followed by another character, so a request path could make it slow.
 */
function withoutTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value[end - 1] === '/') end -= 1;
  return value.slice(0, end);
}

/** A path's segments, without the query, the fragment and trailing slashes. */
function pathSegments(path: string): string[] {
  return withoutTrailingSlashes(path.split(/[?#]/, 1)[0] ?? '').split('/');
}

/** Whether `template`'s segments match `segments` one for one; `{name}` matches any non-empty segment. */
function matchesWholly(template: readonly string[], segments: readonly string[]): boolean {
  return (
    template.length === segments.length &&
    template.every((segment, i) => segment === segments[i] || (isParameter(segment) && (segments[i] ?? '') !== ''))
  );
}

/** Whether `ACT_AS_WRITES` lists this write for the group. A missing path is never listed. */
function actAsWriteListed(group: RouteGroup, method: RouteMethod, path: string | undefined): boolean {
  if (path === undefined) return false;
  const segments = pathSegments(path);
  return (ACT_AS_WRITES[group] ?? []).some(
    (endpoint) => endpoint.method === method && matchesWholly(endpoint.path.split('/'), segments),
  );
}

/**
 * The route group a request path belongs to, by the longest matching template, or null when no group
 * covers it (a route without a group has no scope, so it is refused: 10.8). Takes a concrete path,
 * such as `/v1/contacts/con_1/consents`, or a template, such as `/v1/contacts/{id}/consents`; a query
 * string and trailing slashes are ignored.
 */
export function routeGroupForPath(path: string): RouteGroup | null {
  const segments = pathSegments(path);
  let best: ParsedTemplate | null = null;
  for (const template of TEMPLATES) {
    if (template.segments.length > segments.length) continue;
    const matches = template.segments.every(
      (segment, i) => segment === segments[i] || (isParameter(segment) && (segments[i] ?? '') !== ''),
    );
    if (matches && (best === null || template.segments.length > best.segments.length)) best = template;
  }
  return best?.group ?? null;
}

/** Event names by the object before their first dot (10.5, 10.9 "Events", 14.6). */
const STREAM_EVENT_GROUPS: Readonly<Record<string, RouteGroup>> = {
  call: 'calls',
  call_task: 'call_tasks',
  message: 'messages',
  appointment: 'appointments',
  campaign: 'campaigns',
  knowledge_document: 'knowledge',
  consent: 'consents',
  credential: 'credentials',
  billing: 'billing.account',
};

/**
 * The route group whose read rule decides whether an organization's stream sends an event, because a
 * stream shows "nothing sensitive beyond what the same token could read through `/v1`" (12 "Events
 * stream"). The stream checks it as a GET, with the request's own `actAs`:
 * `isRequestAllowed(permissions, 'GET', group, { actAs })`. Null for operator events (`vendor.*`,
 * `job.dead`, index rebuilds) and any name it doesn't know, which the organization stream never sends;
 * the operator stream needs only `ops.events`.
 */
export function streamEventRouteGroup(eventType: string): RouteGroup | null {
  const object = eventType.split('.', 1)[0] ?? '';
  return Object.hasOwn(STREAM_EVENT_GROUPS, object) ? (STREAM_EVENT_GROUPS[object] ?? null) : null;
}
