import { readFileSync } from 'node:fs';
import { describe, expect, it } from '@devresponse/voice-testing';
import { UPLOAD_KINDS } from '../src/documents.ts';
import { EVENT_TYPES, isOrgEventType, ORG_STREAM_EVENT_TYPES } from '../src/events.ts';
import {
  ACT_AS_HEADER,
  ACT_AS_WRITES,
  APPOINTMENT_FIELD_EXTRA_PERMISSIONS,
  extraPermissionAllowed,
  holdsOperatorPermission,
  isReadMethod,
  isRequestAllowed,
  OPERATOR_PERMISSIONS,
  OPS_ORG_CHANGE_EXTRA_PERMISSIONS,
  operatorPermissionsAllowed,
  ROUTE_GROUPS,
  ROUTE_SCOPES,
  type RouteGroup,
  type RouteMethod,
  requiredScope,
  routeGroupForPath,
  type ScopeRule,
  scopeSatisfies,
  streamEventRouteGroup,
  UPLOAD_KIND_PERMISSIONS,
  VENDOR_SWITCH_EXTRA_PERMISSIONS,
  VOICE_PERMISSION_DESCRIPTION_MAX_LENGTH,
  VOICE_PERMISSION_DESCRIPTIONS,
  VOICE_PERMISSIONS,
  type VoicePermission,
  VoicePermissionSchema,
} from '../src/permissions.ts';
import { DEPENDENCIES } from '../src/vendors/dependency.ts';

const DESIGN = readFileSync(new URL('../../../docs/design/devresponse-voice-design.md', import.meta.url), 'utf8');

/** The design's text from one heading to the next. */
function section(start: string, end: string): string {
  const from = DESIGN.indexOf(start);
  const to = DESIGN.indexOf(end, from + start.length);
  if (from < 0 || to < 0) throw new Error(`the design has no section ${start}`);
  return DESIGN.slice(from, to);
}

const METHODS: readonly RouteMethod[] = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'];
const WRITE_METHODS: readonly RouteMethod[] = ['POST', 'PUT', 'PATCH', 'DELETE'];
const OPS_KEYS: readonly VoicePermission[] = ['voice.ops.read', 'voice.ops.manage'];
const ORG_KEYS: readonly VoicePermission[] = VOICE_PERMISSIONS.filter((key) => !OPS_KEYS.includes(key));
const BILLING_KEYS: readonly VoicePermission[] = ['voice.billing.read', 'voice.billing.manage'];

/** Every key but the ones named. Rules only ever ask for keys, so a token with more never does worse. */
function allBut(...keys: VoicePermission[]): VoicePermission[] {
  return VOICE_PERMISSIONS.filter((key) => !keys.includes(key));
}

const OPS_GROUPS = ROUTE_GROUPS.filter((group) => ROUTE_SCOPES[group].api === 'ops');
const V1_GROUPS = ROUTE_GROUPS.filter((group) => ROUTE_SCOPES[group].api === 'v1');
const BILLING_GROUPS = ROUTE_GROUPS.filter((group) => group.startsWith('billing.'));

/**
 * Every endpoint 10.4 and 14.6 name, with the group that must cover it. Where a row says only "CRUD"
 * or "List; update status", the usual REST endpoints stand in for it.
 */
const ENDPOINTS: ReadonlyArray<readonly [RouteMethod, string, RouteGroup]> = [
  // 10.4 /v1
  ['GET', '/v1/me', 'me'],
  ['GET', '/v1/openapi.json', 'openapi'],
  ['GET', '/v1/org', 'org'],
  ['PATCH', '/v1/org', 'org'],
  // docs/design/billing-design.md, section 10
  ['PUT', '/v1/orgs/{id}/enrolment', 'enrolments'],
  ['GET', '/v1/orgs/{id}/enrolment', 'enrolments'],
  ['POST', '/v1/billing/holds', 'enrolments'],
  ['POST', '/v1/billing/holds/{id}/settle', 'enrolments'],
  ['POST', '/v1/billing/holds/{id}/release', 'enrolments'],
  ['GET', '/v1/agents', 'agents'],
  ['POST', '/v1/agents', 'agents'],
  ['GET', '/v1/agents/{id}', 'agents'],
  ['PATCH', '/v1/agents/{id}', 'agents'],
  ['DELETE', '/v1/agents/{id}', 'agents'],
  ['GET', '/v1/hours', 'facts'],
  ['PUT', '/v1/hours', 'facts'],
  ['GET', '/v1/closures', 'facts'],
  ['POST', '/v1/closures', 'facts'],
  ['DELETE', '/v1/closures/{id}', 'facts'],
  ['GET', '/v1/services', 'facts'],
  ['POST', '/v1/services', 'facts'],
  ['PATCH', '/v1/services/{id}', 'facts'],
  ['GET', '/v1/faqs', 'facts'],
  ['POST', '/v1/faqs', 'facts'],
  ['DELETE', '/v1/faqs/{id}', 'facts'],
  ['GET', '/v1/staff', 'facts'],
  ['POST', '/v1/staff', 'facts'],
  ['GET', '/v1/staff/{id}', 'facts'],
  ['PATCH', '/v1/staff/{id}', 'facts'],
  ['DELETE', '/v1/staff/{id}', 'facts'],
  ['GET', '/v1/availability-rules', 'facts'],
  ['POST', '/v1/availability-rules', 'facts'],
  ['GET', '/v1/availability-rules/{id}', 'facts'],
  ['PATCH', '/v1/availability-rules/{id}', 'facts'],
  ['DELETE', '/v1/availability-rules/{id}', 'facts'],
  ['POST', '/v1/uploads', 'uploads'],
  ['POST', '/v1/uploads/{id}/complete', 'uploads'],
  ['POST', '/v1/knowledge/documents', 'knowledge'],
  ['GET', '/v1/knowledge/documents', 'knowledge'],
  ['GET', '/v1/knowledge/documents/{id}', 'knowledge'],
  ['GET', '/v1/knowledge/documents/{id}/text', 'knowledge'],
  ['GET', '/v1/knowledge/documents/{id}/file', 'knowledge'],
  ['POST', '/v1/knowledge/documents/{id}/reprocess', 'knowledge'],
  ['DELETE', '/v1/knowledge/documents/{id}', 'knowledge'],
  ['POST', '/v1/knowledge/search', 'knowledge'],
  ['GET', '/v1/deletions/{id}', 'deletions'],
  ['GET', '/v1/events/stream', 'events'],
  ['GET', '/v1/numbers', 'numbers'],
  ['GET', '/v1/numbers/available', 'numbers'],
  ['POST', '/v1/numbers', 'numbers'],
  ['PATCH', '/v1/numbers/{id}', 'numbers'],
  ['DELETE', '/v1/numbers/{id}', 'numbers'],
  ['GET', '/v1/credentials', 'credentials'],
  ['PUT', '/v1/credentials/openai', 'credentials'],
  ['PUT', '/v1/credentials/twilio', 'credentials'],
  ['POST', '/v1/credentials/{vendor}/verify', 'credentials'],
  ['DELETE', '/v1/credentials/{vendor}', 'credentials'],
  ['GET', '/v1/contacts', 'contacts'],
  ['POST', '/v1/contacts', 'contacts'],
  ['GET', '/v1/contacts/{id}', 'contacts'],
  ['PATCH', '/v1/contacts/{id}', 'contacts'],
  ['DELETE', '/v1/contacts/{id}', 'contacts'],
  ['POST', '/v1/contacts/{id}/block', 'contacts'],
  ['POST', '/v1/contacts/{id}/unblock', 'contacts'],
  ['PUT', '/v1/contacts/{id}/pin', 'contacts'],
  ['DELETE', '/v1/contacts/{id}/pin', 'contacts'],
  ['GET', '/v1/contacts/{id}/consents', 'consents'],
  ['POST', '/v1/consents', 'consents'],
  ['GET', '/v1/do-not-call', 'do_not_call'],
  ['POST', '/v1/do-not-call', 'do_not_call'],
  ['DELETE', '/v1/do-not-call', 'do_not_call'],
  ['GET', '/v1/calls', 'calls'],
  ['GET', '/v1/calls/{id}', 'calls'],
  ['GET', '/v1/calls/{id}/recording', 'calls'],
  ['POST', '/v1/calls/{id}/archive', 'calls'],
  ['DELETE', '/v1/calls/{id}', 'calls'],
  ['POST', '/v1/call-tasks', 'call_tasks'],
  ['GET', '/v1/call-tasks', 'call_tasks'],
  ['GET', '/v1/call-tasks/{id}', 'call_tasks'],
  ['POST', '/v1/call-tasks/{id}/cancel', 'call_tasks'],
  ['POST', '/v1/code-messages', 'code_messages'],
  ['GET', '/v1/code-messages', 'code_messages'],
  ['GET', '/v1/code-messages/{id}', 'code_messages'],
  ['POST', '/v1/campaigns', 'campaigns'],
  ['GET', '/v1/campaigns', 'campaigns'],
  ['POST', '/v1/campaigns/{id}/contacts', 'campaigns'],
  ['POST', '/v1/campaigns/{id}/start', 'campaigns'],
  ['POST', '/v1/campaigns/{id}/pause', 'campaigns'],
  ['POST', '/v1/campaigns/{id}/cancel', 'campaigns'],
  ['GET', '/v1/campaigns/{id}/results', 'campaigns'],
  ['GET', '/v1/appointments', 'appointments'],
  ['POST', '/v1/appointments', 'appointments'],
  ['GET', '/v1/appointments/{id}', 'appointments'],
  ['PATCH', '/v1/appointments/{id}', 'appointments'],
  ['DELETE', '/v1/appointments/{id}', 'appointments'],
  ['GET', '/v1/messages', 'messages'],
  ['PATCH', '/v1/messages/{id}', 'messages'],
  // The unified inbox (db/README.md, "The inbox")
  ['GET', '/v1/inbox/conversations', 'inbox'],
  ['GET', '/v1/inbox/conversations/{id}', 'inbox'],
  ['PATCH', '/v1/inbox/conversations/{id}', 'inbox'],
  ['POST', '/v1/inbox/conversations/{id}/notes', 'inbox'],
  ['POST', '/v1/inbox/conversations/{id}/replies', 'inbox'],
  ['POST', '/v1/inbox/conversations/{id}/read', 'inbox'],
  ['PUT', '/v1/inbox/conversations/{id}/labels/{label_id}', 'inbox'],
  ['DELETE', '/v1/inbox/conversations/{id}/labels/{label_id}', 'inbox'],
  ['GET', '/v1/inbox/labels', 'inbox'],
  ['POST', '/v1/inbox/labels', 'inbox'],
  ['PATCH', '/v1/inbox/labels/{id}', 'inbox'],
  ['DELETE', '/v1/inbox/labels/{id}', 'inbox'],
  ['GET', '/v1/inbox/views', 'inbox'],
  ['POST', '/v1/inbox/views', 'inbox'],
  ['PATCH', '/v1/inbox/views/{id}', 'inbox'],
  ['DELETE', '/v1/inbox/views/{id}', 'inbox'],
  ['GET', '/v1/dashboard', 'dashboard'],
  ['GET', '/v1/usage', 'usage'],
  ['GET', '/v1/webhooks', 'webhooks'],
  ['POST', '/v1/webhooks', 'webhooks'],
  ['GET', '/v1/webhooks/{id}', 'webhooks'],
  ['PATCH', '/v1/webhooks/{id}', 'webhooks'],
  ['DELETE', '/v1/webhooks/{id}', 'webhooks'],
  ['GET', '/v1/webhooks/{id}/deliveries', 'webhooks'],
  ['POST', '/v1/webhooks/{id}/deliveries/{delivery}/replay', 'webhooks'],
  ['GET', '/v1/audit', 'audit'],
  // 14.6 /v1/billing
  ['GET', '/v1/billing/plans', 'billing.plans'],
  ['GET', '/v1/billing/account', 'billing.account'],
  ['GET', '/v1/billing/credits', 'billing.account'],
  ['GET', '/v1/billing/entitlements', 'billing.entitlements'],
  ['POST', '/v1/billing/checkout', 'billing.checkout'],
  ['PUT', '/v1/billing/auto-top-up', 'billing.checkout'],
  ['POST', '/v1/billing/promo-codes/check', 'billing.checkout'],
  ['POST', '/v1/billing/promo-codes/redeem', 'billing.checkout'],
  ['GET', '/v1/billing/orders/{id}', 'billing.checkout'],
  ['GET', '/v1/billing/change-plan', 'billing.checkout'],
  ['POST', '/v1/billing/change-plan', 'billing.checkout'],
  ['GET', '/v1/billing/extra-numbers', 'billing.checkout'],
  ['PUT', '/v1/billing/extra-numbers', 'billing.checkout'],
  ['POST', '/v1/billing/cancel', 'billing.checkout'],
  ['POST', '/v1/billing/portal', 'billing.portal'],
  ['GET', '/v1/billing/cycles', 'billing.history'],
  ['GET', '/v1/billing/invoices', 'billing.history'],
  ['GET', '/v1/billing/ledger', 'billing.history'],
  // 10.4 /v1/ops
  ['GET', '/v1/ops/orgs', 'ops.orgs'],
  ['PUT', '/v1/ops/orgs/{id}', 'ops.orgs'],
  ['GET', '/v1/ops/orgs/{id}', 'ops.orgs'],
  ['PATCH', '/v1/ops/orgs/{id}', 'ops.orgs'],
  ['POST', '/v1/ops/orgs/{id}/suspend', 'ops.orgs'],
  ['POST', '/v1/ops/orgs/{id}/resume', 'ops.orgs'],
  ['GET', '/v1/ops/vendors', 'ops.vendors'],
  ['POST', '/v1/ops/vendors/{dependency}/failover', 'ops.vendors'],
  ['POST', '/v1/ops/vendors/{dependency}/switch-back', 'ops.vendors'],
  ['POST', '/v1/ops/vendors/{dependency}/prepare', 'ops.vendors'],
  ['GET', '/v1/ops/search-index', 'ops.search_index'],
  ['POST', '/v1/ops/search-index/orgs/{id}/resync', 'ops.search_index'],
  ['POST', '/v1/ops/routes/{route}/test', 'ops.routes'],
  ['POST', '/v1/ops/drills/{scenario}', 'ops.routes'],
  ['GET', '/v1/ops/drills/{id}', 'ops.routes'],
  ['GET', '/v1/ops/credentials', 'ops.credentials'],
  ['POST', '/v1/ops/credentials/{id}/recheck', 'ops.credentials'],
  ['GET', '/v1/ops/usage', 'ops.usage'],
  ['GET', '/v1/ops/jobs', 'ops.jobs'],
  ['POST', '/v1/ops/jobs/{id}/retry', 'ops.jobs'],
  ['POST', '/v1/ops/jobs/{id}/cancel', 'ops.jobs'],
  ['GET', '/v1/ops/calls', 'ops.calls'],
  ['POST', '/v1/ops/calls/{id}/hangup', 'ops.calls'],
  ['GET', '/v1/ops/dncl/scrubs', 'ops.dncl'],
  ['POST', '/v1/ops/dncl/refresh', 'ops.dncl'],
  ['GET', '/v1/ops/audit', 'ops.audit'],
  ['GET', '/v1/ops/health', 'ops.health'],
  ['GET', '/v1/ops/probes', 'ops.health'],
  ['GET', '/v1/ops/slos', 'ops.health'],
  ['GET', '/v1/ops/events/stream', 'ops.events'],
  // 21.4
  ['GET', '/v1/chat/widgets', 'chat.widgets'],
  ['POST', '/v1/chat/widgets', 'chat.widgets'],
  ['PATCH', '/v1/chat/widgets/{id}', 'chat.widgets'],
  ['DELETE', '/v1/chat/widgets/{id}', 'chat.widgets'],
  ['GET', '/v1/chat/channels', 'chat.channels'],
  ['POST', '/v1/chat/channels', 'chat.channels'],
  ['GET', '/v1/chat/channels/{id}', 'chat.channels'],
  ['PATCH', '/v1/chat/channels/{id}', 'chat.channels'],
  ['DELETE', '/v1/chat/channels/{id}', 'chat.channels'],
  ['GET', '/v1/chat/conversations', 'chat.conversations'],
  ['GET', '/v1/chat/conversations/{id}', 'chat.conversations'],
  ['PATCH', '/v1/chat/conversations/{id}', 'chat.conversations'],
  ['POST', '/v1/chat/conversations/{id}/messages', 'chat.conversations'],
  ['DELETE', '/v1/chat/conversations/{id}', 'chat.conversations'],
  ['GET', '/v1/chat/usage', 'chat.usage'],
  // 22.3
  ['GET', '/v1/ops/qr/codes/{slug}', 'ops.qr'],
  ['PATCH', '/v1/ops/qr/codes/{slug}', 'ops.qr'],
  ['GET', '/v1/qr/codes', 'qr'],
  ['POST', '/v1/qr/codes', 'qr'],
  ['GET', '/v1/qr/codes/{id}', 'qr'],
  ['PATCH', '/v1/qr/codes/{id}', 'qr'],
  ['DELETE', '/v1/qr/codes/{id}', 'qr'],
  ['GET', '/v1/qr/settings', 'qr'],
  ['PATCH', '/v1/qr/settings', 'qr'],
  // The email channel (modules/email/service)
  ['GET', '/v1/email/mailboxes', 'email.mailboxes'],
  ['POST', '/v1/email/mailboxes', 'email.mailboxes'],
  ['GET', '/v1/email/mailboxes/{id}', 'email.mailboxes'],
  ['PATCH', '/v1/email/mailboxes/{id}', 'email.mailboxes'],
  ['DELETE', '/v1/email/mailboxes/{id}', 'email.mailboxes'],
  ['GET', '/v1/email/threads', 'email.threads'],
  ['GET', '/v1/email/threads/{id}/messages', 'email.threads'],
  ['GET', '/v1/email/messages/{id}/body', 'email.threads'],
  ['GET', '/v1/ops/chat/settings', 'ops.chat'],
  ['PATCH', '/v1/ops/chat/settings', 'ops.chat'],
  ['GET', '/v1/ops/chat/orgs/{id}', 'ops.chat'],
  ['PUT', '/v1/ops/chat/orgs/{id}', 'ops.chat'],
  // The sms module (W2-SMS)
  ['GET', '/v1/sms/threads', 'sms'],
  ['GET', '/v1/sms/threads/{id}/messages', 'sms'],
  // 14.6 /v1/ops/billing
  ['GET', '/v1/ops/billing/catalog', 'ops.billing.catalog'],
  ['POST', '/v1/ops/billing/catalog/plan', 'ops.billing.catalog'],
  ['POST', '/v1/ops/billing/catalog/apply', 'ops.billing.catalog'],
  ['POST', '/v1/ops/billing/catalog/verify', 'ops.billing.catalog'],
  ['GET', '/v1/ops/billing/accounts', 'ops.billing.accounts'],
  ['PUT', '/v1/ops/billing/accounts/{org}/managed', 'ops.billing.accounts'],
  ['DELETE', '/v1/ops/billing/accounts/{org}/managed', 'ops.billing.accounts'],
  ['POST', '/v1/ops/billing/accounts/{org}/credits', 'ops.billing.accounts'],
  ['POST', '/v1/ops/billing/accounts/{org}/end-plan', 'ops.billing.accounts'],
  ['GET', '/v1/ops/billing/orders', 'ops.billing.accounts'],
  ['POST', '/v1/ops/billing/orders/{id}/resolve', 'ops.billing.accounts'],
  ['GET', '/v1/ops/billing/invoices', 'ops.billing.accounts'],
  ['POST', '/v1/ops/billing/invoices/{id}/refund', 'ops.billing.accounts'],
  ['GET', '/v1/ops/billing/promo-campaigns', 'ops.billing.promos'],
  ['POST', '/v1/ops/billing/promo-campaigns', 'ops.billing.promos'],
  ['PATCH', '/v1/ops/billing/promo-campaigns/{id}', 'ops.billing.promos'],
  ['GET', '/v1/ops/billing/promo-campaigns/{id}/codes', 'ops.billing.promos'],
  ['POST', '/v1/ops/billing/promo-campaigns/{id}/codes', 'ops.billing.promos'],
  ['DELETE', '/v1/ops/billing/promo-campaigns/{id}/codes/{code}', 'ops.billing.promos'],
  ['GET', '/v1/ops/billing/promo-campaigns/{id}/redemptions', 'ops.billing.promos'],
  ['GET', '/v1/ops/billing/margins', 'ops.billing.margins'],
  ['GET', '/v1/ops/billing/checks', 'ops.billing.checks'],
  ['POST', '/v1/ops/billing/checks', 'ops.billing.checks'],
  ['POST', '/v1/ops/billing/findings/{id}/accept', 'ops.billing.checks'],
  ['GET', '/v1/ops/billing/provider', 'ops.billing.provider'],
  ['POST', '/v1/ops/billing/provider/leave', 'ops.billing.provider'],
  ['POST', '/v1/ops/billing/provider/stay', 'ops.billing.provider'],
];

/** The rules a group has, read then write, leaving out a missing one. */
function rulesOf(group: RouteGroup): ScopeRule[] {
  const { read, write } = ROUTE_SCOPES[group];
  return [read, write].filter((rule): rule is ScopeRule => rule !== null);
}

function keysOf(rule: ScopeRule): readonly VoicePermission[] {
  return rule.kind === 'token' ? [] : rule.permissions;
}

describe('the voice.* catalog (10.9 "Permissions")', () => {
  it('has the ten keys 10.9 lists, in its order, and the one the billing design adds (QUESTIONS.md Q285)', () => {
    const row = DESIGN.split('\n').find((line) => line.startsWith('| Permissions |')) ?? '';
    const listed = [...row.matchAll(/`(voice\.[a-z]+\.[a-z]+)`/g)].map((match) => match[1]);
    expect(listed).toHaveLength(10);
    expect(VOICE_PERMISSIONS.filter((key) => key !== 'voice.enrolments.manage') as string[]).toEqual(listed);
    expect(VOICE_PERMISSIONS).toHaveLength(11);
  });

  it('describes each key in one line', () => {
    expect(Object.keys(VOICE_PERMISSION_DESCRIPTIONS).sort()).toEqual([...VOICE_PERMISSIONS].sort());
    for (const key of VOICE_PERMISSIONS) {
      const description = VOICE_PERMISSION_DESCRIPTIONS[key];
      expect(description.length).toBeGreaterThan(10);
      expect(description.length).toBeLessThanOrEqual(VOICE_PERMISSION_DESCRIPTION_MAX_LENGTH);
      expect(description).not.toMatch(/[\r\n]/);
      expect(description).not.toMatch(/\.$/);
    }
  });

  it('parses only the keys of the catalog', () => {
    for (const key of VOICE_PERMISSIONS) expect(VoicePermissionSchema.parse(key)).toBe(key);
    for (const bad of ['voice.*', 'voice.calls.write', 'voice.ops', 'admin.orgs.read', 'VOICE.CALLS.READ', '']) {
      expect(VoicePermissionSchema.safeParse(bad).success).toBe(false);
    }
  });
});

describe('every route group in 10.4 and 14.6 has a scope', () => {
  it('maps each named endpoint to its group, which has a rule for the method', () => {
    for (const [method, path, group] of ENDPOINTS) {
      const found = routeGroupForPath(path);
      if (found !== group) throw new Error(`${method} ${path} maps to ${String(found)}, not ${group}`);
      if (requiredScope(method, group) === null) throw new Error(`${method} ${path} has no rule in ${group}`);
      expect(ROUTE_SCOPES[group].api).toBe(path.startsWith('/v1/ops/') ? 'ops' : 'v1');
    }
  });

  it('reaches every group from some endpoint, and every rule from some method', () => {
    for (const group of ROUTE_GROUPS) {
      const endpoints = ENDPOINTS.filter(([, , covering]) => covering === group);
      if (endpoints.length === 0) throw new Error(`no endpoint of 10.4 or 14.6 is in ${group}`);
      const { read, write } = ROUTE_SCOPES[group];
      expect(endpoints.some(([method]) => isReadMethod(method))).toBe(read !== null);
      expect(endpoints.some(([method]) => !isReadMethod(method))).toBe(write !== null);
    }
  });

  it('covers every /v1 path written in 10.4 and 14.6', () => {
    const text = section('### 10.4 ', '### 10.5 ') + section('### 14.6 ', '### 14.7 ');
    const paths = [...text.matchAll(/(?<![\w/])\/v1(?:\/[\w.{}-]+)*/g)].map((match) => match[0]);
    expect(paths.length).toBeGreaterThan(60);
    const templates = ROUTE_GROUPS.flatMap((group) => ROUTE_SCOPES[group].paths);
    // Credits are paid in advance, so there is no overage to cap (docs/design/billing-design.md, section 12).
    const gone = new Set(['/v1/billing/cap']);
    for (const path of paths) {
      if (gone.has(path)) continue;
      const covered = routeGroupForPath(path) !== null || templates.some((template) => template.startsWith(`${path}/`));
      if (!covered) throw new Error(`the design names ${path}, which no route group covers`);
    }
  });

  it('lists each group once, with paths under its own API and no template twice', () => {
    expect(new Set(ROUTE_GROUPS).size).toBe(ROUTE_GROUPS.length);
    expect(Object.keys(ROUTE_SCOPES).sort()).toEqual([...ROUTE_GROUPS].sort());
    const templates = ROUTE_GROUPS.flatMap((group) => ROUTE_SCOPES[group].paths);
    expect(new Set(templates).size).toBe(templates.length);
    for (const group of ROUTE_GROUPS) {
      const { api, paths } = ROUTE_SCOPES[group];
      expect(paths.length).toBeGreaterThan(0);
      for (const path of paths) {
        expect(path).toMatch(/^\/v1(?:\/(?:[a-z][a-z0-9.-]*|\{[a-z]+\}))+$/);
        expect(path.startsWith('/v1/ops/')).toBe(api === 'ops');
        expect(routeGroupForPath(path)).toBe(group);
      }
    }
  });

  it('names only catalog keys, and never an empty list', () => {
    for (const group of ROUTE_GROUPS) {
      const rules = rulesOf(group);
      expect(rules.length).toBeGreaterThan(0);
      for (const rule of rules) {
        if (rule.kind === 'token') continue;
        expect(rule.permissions.length).toBeGreaterThan(0);
        expect(new Set(rule.permissions).size).toBe(rule.permissions.length);
        for (const key of rule.permissions) expect(VOICE_PERMISSIONS).toContain(key);
      }
    }
  });

  it('needs only a valid token for /v1/me, the OpenAPI document and what the tier has, and nothing else does', () => {
    expect(isRequestAllowed([], 'GET', 'me')).toBe(true);
    expect(isRequestAllowed([], 'GET', 'openapi')).toBe(true);
    for (const method of WRITE_METHODS) expect(requiredScope(method, 'me')).toBeNull();
    const tokenOnly = ROUTE_GROUPS.filter((group) => rulesOf(group).some((rule) => rule.kind === 'token'));
    expect(tokenOnly).toEqual(['me', 'openapi', 'billing.entitlements']);
  });
});

describe('operator groups need voice.ops.* (10.4 "Scopes")', () => {
  it('has the twenty /v1/ops groups and the rest under /v1', () => {
    expect(OPS_GROUPS).toHaveLength(20);
    expect(V1_GROUPS.length + OPS_GROUPS.length).toBe(ROUTE_GROUPS.length);
  });

  it('refuses every /v1/ops call to a token with every organization key but no ops key', () => {
    for (const group of OPS_GROUPS) {
      for (const method of METHODS) expect(isRequestAllowed(ORG_KEYS, method, group)).toBe(false);
    }
  });

  it('lets voice.ops.read read and only voice.ops.manage write', () => {
    for (const group of OPS_GROUPS) {
      const { read, write } = ROUTE_SCOPES[group];
      expect(read).not.toBeNull();
      expect(isRequestAllowed(['voice.ops.read'], 'GET', group)).toBe(true);
      expect(isRequestAllowed(['voice.ops.manage'], 'GET', group)).toBe(true);
      for (const method of WRITE_METHODS) expect(isRequestAllowed(['voice.ops.read'], method, group)).toBe(false);
      if (write === null) continue;
      expect(isRequestAllowed(allBut('voice.ops.manage'), 'POST', group)).toBe(false);
      expect(isRequestAllowed(['voice.ops.manage', 'voice.billing.manage'], 'POST', group)).toBe(true);
    }
  });

  it("needs voice.billing.manage too for an operator's billing change (14.9)", () => {
    for (const group of ['ops.billing.catalog', 'ops.billing.accounts', 'ops.billing.provider'] as const) {
      expect(isRequestAllowed(['voice.ops.manage'], 'POST', group)).toBe(false);
      expect(isRequestAllowed(['voice.ops.manage', 'voice.billing.manage'], 'PUT', group)).toBe(true);
    }
    expect(VENDOR_SWITCH_EXTRA_PERMISSIONS.payments).toBe('voice.billing.manage');
    for (const dependency of Object.keys(VENDOR_SWITCH_EXTRA_PERMISSIONS)) {
      expect(DEPENDENCIES as readonly string[]).toContain(dependency);
    }
  });

  it("needs voice.billing.manage too when an operator's organization patch changes allowances (14.9; Q50)", () => {
    expect(OPS_ORG_CHANGE_EXTRA_PERMISSIONS).toEqual({ allowances: 'voice.billing.manage' });
    // The group's own rule does not ask for it, so the handler must: the constant is the only place it is stated.
    expect(isRequestAllowed(['voice.ops.manage'], 'PATCH', 'ops.orgs')).toBe(true);
    const managed = requiredScope('PUT', 'ops.billing.accounts');
    expect(managed?.kind).toBe('all');
    expect(managed === null || managed.kind === 'token' ? [] : managed.permissions).toContain(
      OPS_ORG_CHANGE_EXTRA_PERMISSIONS.allowances,
    );
  });

  it("counts operator keys only for the operator's own organization, and for none when it is not configured", () => {
    expect([...OPERATOR_PERMISSIONS]).toEqual(OPS_KEYS);
    expect(operatorPermissionsAllowed('org_operator', 'org_operator')).toBe(true);
    expect(operatorPermissionsAllowed('org_customer', 'org_operator')).toBe(false);
    expect(operatorPermissionsAllowed('org_operator', null)).toBe(false);
    expect(operatorPermissionsAllowed('', '')).toBe(false);
    expect(operatorPermissionsAllowed('org_operator', '')).toBe(false);
    expect(operatorPermissionsAllowed('ORG_OPERATOR', 'org_operator')).toBe(false);
    for (const key of OPS_KEYS) expect(holdsOperatorPermission([key])).toBe(true);
    expect(holdsOperatorPermission([...ORG_KEYS])).toBe(false);
    expect(holdsOperatorPermission([])).toBe(false);
  });

  it('names as operator keys exactly the keys that open /v1/ops and DR-Act-As', () => {
    const asked = new Set<VoicePermission>();
    for (const group of OPS_GROUPS) for (const rule of rulesOf(group)) for (const key of keysOf(rule)) asked.add(key);
    for (const group of V1_GROUPS) {
      for (const method of METHODS) {
        const rule = requiredScope(method, group, { actAs: true });
        if (rule !== null) for (const key of keysOf(rule)) asked.add(key);
      }
    }
    asked.delete('voice.billing.manage');
    expect([...asked].sort()).toEqual([...OPERATOR_PERMISSIONS].sort());
  });

  it('never asks an organization-level route for an ops key: operators come in through DR-Act-As', () => {
    for (const group of V1_GROUPS) {
      for (const rule of rulesOf(group)) for (const key of keysOf(rule)) expect(OPS_KEYS).not.toContain(key);
    }
    for (const group of V1_GROUPS) {
      const reads = ROUTE_SCOPES[group].read;
      if (reads !== null && reads.kind !== 'token') expect(isRequestAllowed(OPS_KEYS, 'GET', group)).toBe(false);
    }
  });
});

describe('billing needs voice.billing.* (BL-2, 14.6, 14.9)', () => {
  it('has the six /v1/billing groups', () => {
    expect(BILLING_GROUPS).toEqual([
      'billing.plans',
      'billing.account',
      'billing.entitlements',
      'billing.checkout',
      'billing.portal',
      'billing.history',
    ]);
  });

  /** Every member reads what the tier has; it shows no money (docs/design/billing-design.md, section 10). */
  const OF_MONEY = [...BILLING_GROUPS.filter((group) => group !== 'billing.entitlements'), 'usage' as const];

  it('lets every member read what the tier has, and an operator acting for them', () => {
    expect(isRequestAllowed([], 'GET', 'billing.entitlements')).toBe(true);
    expect(isRequestAllowed(['voice.ops.read'], 'GET', 'billing.entitlements', { actAs: true })).toBe(true);
    expect(isRequestAllowed([...VOICE_PERMISSIONS], 'POST', 'billing.entitlements')).toBe(false);
  });

  it('refuses billing and usage to a token with every other key', () => {
    for (const group of OF_MONEY) {
      for (const method of METHODS) expect(isRequestAllowed(allBut(...BILLING_KEYS), method, group)).toBe(false);
    }
  });

  it('lets voice.billing.read read, and only voice.billing.manage change billing', () => {
    for (const group of OF_MONEY) {
      const { read, write } = ROUTE_SCOPES[group];
      if (read !== null) {
        expect(isRequestAllowed(['voice.billing.read'], 'GET', group)).toBe(true);
        expect(isRequestAllowed(['voice.billing.manage'], 'GET', group)).toBe(true);
      }
      if (write !== null) {
        expect(isRequestAllowed(['voice.billing.read'], 'POST', group)).toBe(false);
        expect(isRequestAllowed(['voice.billing.manage'], 'POST', group)).toBe(true);
      }
    }
  });

  it('needs voice.billing.manage for every write that can cost money', () => {
    const costly: ReadonlyArray<readonly [RouteGroup, RouteMethod]> = [
      ['billing.checkout', 'POST'],
      ['billing.portal', 'POST'],
      ['numbers', 'POST'],
      ['ops.billing.catalog', 'POST'],
      ['ops.billing.accounts', 'PUT'],
    ];
    for (const [group, method] of costly) {
      expect(isRequestAllowed(allBut('voice.billing.manage'), method, group)).toBe(false);
      expect(isRequestAllowed(allBut('voice.billing.manage'), method, group, { actAs: true })).toBe(false);
    }
    expect(isRequestAllowed(['voice.agents.manage', 'voice.billing.manage'], 'POST', 'numbers')).toBe(true);
    expect(isRequestAllowed(['voice.agents.manage'], 'GET', 'numbers')).toBe(true);
    // Which agent answers a number costs nothing, so whoever sets up the agents decides it.
    expect(isRequestAllowed(['voice.agents.manage'], 'PATCH', 'numbers')).toBe(true);
    expect(isRequestAllowed(['voice.agents.manage'], 'DELETE', 'numbers')).toBe(false);
    expect(isRequestAllowed(['voice.billing.manage'], 'PATCH', 'numbers')).toBe(false);
    expect(isRequestAllowed(['voice.ops.manage'], 'PATCH', 'numbers', { actAs: true })).toBe(true);
    expect(isRequestAllowed(['voice.ops.read'], 'PATCH', 'numbers', { actAs: true })).toBe(false);
  });
});

describe('the other named and derived rules', () => {
  it('lets only voice.credentials.manage near credentials, and never through DR-Act-As (7.5, 12)', () => {
    for (const method of METHODS) {
      expect(isRequestAllowed(allBut('voice.credentials.manage'), method, 'credentials')).toBe(false);
      expect(isRequestAllowed(['voice.credentials.manage'], method, 'credentials')).toBe(true);
      expect(isRequestAllowed([...VOICE_PERMISSIONS], method, 'credentials', { actAs: true })).toBe(false);
    }
  });

  it('needs both managers to change the organization, and either to read it', () => {
    expect(isRequestAllowed(['voice.agents.manage'], 'GET', 'org')).toBe(true);
    expect(isRequestAllowed(['voice.outbound.manage'], 'GET', 'org')).toBe(true);
    expect(isRequestAllowed(['voice.agents.manage'], 'PATCH', 'org')).toBe(false);
    expect(isRequestAllowed(['voice.outbound.manage'], 'PATCH', 'org')).toBe(false);
    expect(isRequestAllowed(['voice.agents.manage', 'voice.outbound.manage'], 'PATCH', 'org')).toBe(true);
  });

  it('needs voice.knowledge.manage for knowledge, its search and its deletion evidence (8)', () => {
    for (const group of ['knowledge', 'deletions'] as const) {
      expect(isRequestAllowed(allBut('voice.knowledge.manage'), 'GET', group)).toBe(false);
      expect(isRequestAllowed(['voice.knowledge.manage'], 'GET', group)).toBe(true);
    }
    expect(isRequestAllowed(['voice.knowledge.manage'], 'POST', 'knowledge')).toBe(true);
  });

  it('needs voice.outbound.manage for contacts, consents, do-not-call, call tasks and campaigns', () => {
    for (const group of ['contacts', 'consents', 'do_not_call', 'call_tasks', 'campaigns'] as const) {
      for (const method of METHODS) {
        // Call tasks are read with either calls key too (below).
        if (group === 'call_tasks' && isReadMethod(method)) continue;
        expect(isRequestAllowed(allBut('voice.outbound.manage'), method, group)).toBe(false);
        expect(isRequestAllowed(['voice.outbound.manage'], method, group)).toBe(true);
      }
    }
  });

  it('reads call tasks with voice.outbound.manage or either calls key, and changes them only with the first (tasks Q5)', () => {
    const readers = ['voice.outbound.manage', 'voice.calls.read', 'voice.calls.manage'] as const;
    for (const method of ['GET', 'HEAD'] as const) {
      for (const key of readers) expect(isRequestAllowed([key], method, 'call_tasks')).toBe(true);
      expect(isRequestAllowed(allBut(...readers), method, 'call_tasks')).toBe(false);
    }
    for (const method of WRITE_METHODS) {
      expect(isRequestAllowed(['voice.calls.read', 'voice.calls.manage'], method, 'call_tasks')).toBe(false);
    }
    // The events stream follows the read rule (12 "Events stream").
    expect(streamEventRouteGroup('call_task.updated')).toBe('call_tasks');
  });

  it('reads call outputs with either calls key and handles them with voice.calls.manage (review item 54)', () => {
    for (const group of ['calls', 'appointments', 'messages'] as const) {
      expect(isRequestAllowed(['voice.calls.read'], 'GET', group)).toBe(true);
      expect(isRequestAllowed(['voice.calls.manage'], 'GET', group)).toBe(true);
      expect(isRequestAllowed(allBut('voice.calls.read', 'voice.calls.manage'), 'GET', group)).toBe(false);
      for (const method of ['POST', 'PUT', 'PATCH'] as const) {
        expect(isRequestAllowed(['voice.calls.manage'], method, group)).toBe(true);
        expect(isRequestAllowed(allBut('voice.calls.manage'), method, group)).toBe(false);
      }
    }
    // Front-desk staff who only read calls still change nothing.
    expect(isRequestAllowed(['voice.calls.read'], 'PATCH', 'messages')).toBe(false);
    expect(isRequestAllowed(['voice.calls.read', 'voice.agents.manage'], 'POST', 'calls')).toBe(false);
  });

  it('deletes a call, an appointment or a chat for good only with voice.calls.read and voice.agents.manage (review item 54)', () => {
    expect(ROUTE_GROUPS.filter((group) => ROUTE_SCOPES[group].delete !== undefined)).toEqual([
      'calls',
      'appointments',
      'chat.conversations',
    ]);
    for (const group of ['calls', 'appointments', 'chat.conversations'] as const) {
      expect(isRequestAllowed(['voice.calls.read', 'voice.agents.manage'], 'DELETE', group)).toBe(true);
      expect(isRequestAllowed(['voice.calls.manage'], 'DELETE', group)).toBe(false);
      expect(isRequestAllowed(['voice.calls.manage', 'voice.agents.manage'], 'DELETE', group)).toBe(false);
      expect(isRequestAllowed(allBut('voice.agents.manage'), 'DELETE', group)).toBe(false);
      expect(isRequestAllowed(allBut('voice.calls.read'), 'DELETE', group)).toBe(false);
      // Archiving is not deleting.
      expect(isRequestAllowed(['voice.calls.manage'], 'POST', group)).toBe(true);
    }
    // An operator deletes as any other write: voice.ops.manage acts (10.4).
    expect(isRequestAllowed(['voice.ops.manage'], 'DELETE', 'calls', { actAs: true })).toBe(true);
    expect(isRequestAllowed(['voice.ops.read'], 'DELETE', 'calls', { actAs: true })).toBe(false);
  });

  it('needs voice.outbound.manage too to turn on an appointment reminder call, and never with DR-Act-As (10.4; Q48; review item 45)', () => {
    expect(APPOINTMENT_FIELD_EXTRA_PERMISSIONS).toEqual({ reminder_call: 'voice.outbound.manage' });
    // The group's own rule does not ask for it, so the handler must: the constant is the only place it is stated.
    expect(isRequestAllowed(['voice.calls.manage'], 'PATCH', 'appointments')).toBe(true);
    const outbound = requiredScope('POST', 'call_tasks');
    expect(outbound === null || outbound.kind === 'token' ? [] : outbound.permissions).toEqual([
      APPOINTMENT_FIELD_EXTRA_PERMISSIONS.reminder_call,
    ]);
    const extra = APPOINTMENT_FIELD_EXTRA_PERMISSIONS.reminder_call;
    expect(extraPermissionAllowed(['voice.calls.manage'], extra)).toBe(false);
    expect(extraPermissionAllowed(['voice.calls.manage', 'voice.outbound.manage'], extra)).toBe(true);
    expect(extraPermissionAllowed([...VOICE_PERMISSIONS], extra, { actAs: true })).toBe(false);
  });

  it("lets voice.ops.manage stand in for a handler's extra key with DR-Act-As, with voice.billing.manage too for billing (10.4, 14.9)", () => {
    expect(extraPermissionAllowed(['voice.knowledge.manage'], 'voice.knowledge.manage')).toBe(true);
    expect(extraPermissionAllowed(['voice.ops.manage'], 'voice.knowledge.manage')).toBe(false);
    expect(extraPermissionAllowed(['voice.ops.manage'], 'voice.knowledge.manage', { actAs: true })).toBe(true);
    expect(extraPermissionAllowed(['voice.ops.read'], 'voice.agents.manage', { actAs: true })).toBe(false);
    expect(extraPermissionAllowed(ORG_KEYS, 'voice.agents.manage', { actAs: true })).toBe(false);
    expect(extraPermissionAllowed(['voice.ops.manage'], 'voice.billing.manage', { actAs: true })).toBe(false);
    expect(
      extraPermissionAllowed(['voice.ops.manage', 'voice.billing.manage'], 'voice.billing.manage', { actAs: true }),
    ).toBe(true);
  });

  it('opens uploads to either manager and then checks the kind (10.9 "Signed uploads")', () => {
    expect(requiredScope('GET', 'uploads')).toBeNull();
    expect(isRequestAllowed(['voice.agents.manage'], 'POST', 'uploads')).toBe(true);
    expect(isRequestAllowed(['voice.knowledge.manage'], 'POST', 'uploads')).toBe(true);
    expect(isRequestAllowed(allBut('voice.agents.manage', 'voice.knowledge.manage'), 'POST', 'uploads')).toBe(false);
    expect(Object.keys(UPLOAD_KIND_PERMISSIONS).sort()).toEqual([...UPLOAD_KINDS].sort());
    expect(UPLOAD_KIND_PERMISSIONS.knowledge_document).toBe('voice.knowledge.manage');
    expect(UPLOAD_KIND_PERMISSIONS.greeting).toBe('voice.agents.manage');
  });

  it('opens the events stream to any organization key that reads something (10.9, 12)', () => {
    // The enrolment key reads nothing of its own organization (QUESTIONS.md Q285).
    const readers = ORG_KEYS.filter((key) => key !== 'voice.enrolments.manage');
    for (const key of readers) expect(isRequestAllowed([key], 'GET', 'events')).toBe(true);
    expect(isRequestAllowed([], 'GET', 'events')).toBe(false);
    expect(requiredScope('POST', 'events')).toBeNull();
  });

  it('keeps webhooks and the audit log with voice.credentials.manage', () => {
    for (const group of ['webhooks', 'audit'] as const) {
      expect(isRequestAllowed(allBut('voice.credentials.manage'), 'GET', group)).toBe(false);
      expect(isRequestAllowed(['voice.credentials.manage'], 'GET', group)).toBe(true);
    }
    expect(requiredScope('POST', 'audit')).toBeNull();
    for (const method of WRITE_METHODS)
      expect(isRequestAllowed(['voice.credentials.manage'], method, 'webhooks')).toBe(true);
  });
});

describe('DR-Act-As (10.4 "Act as an organization")', () => {
  it('is the header 10.4 names', () => {
    expect(ACT_AS_HEADER).toBe('DR-Act-As');
  });

  it('lets voice.ops.manage act and voice.ops.read only read', () => {
    for (const group of V1_GROUPS) {
      if (ROUTE_SCOPES[group].actAs !== 'read_write') continue;
      const { read, write } = ROUTE_SCOPES[group];
      if (read !== null) {
        expect(isRequestAllowed(['voice.ops.read'], 'GET', group, { actAs: true })).toBe(true);
        expect(isRequestAllowed(['voice.ops.manage'], 'GET', group, { actAs: true })).toBe(true);
      }
      if (write !== null) {
        const changesBilling = write.kind !== 'token' && write.permissions.includes('voice.billing.manage');
        expect(isRequestAllowed(['voice.ops.manage'], 'POST', group, { actAs: true })).toBe(!changesBilling);
        expect(isRequestAllowed(['voice.ops.manage', 'voice.billing.manage'], 'POST', group, { actAs: true })).toBe(
          true,
        );
        expect(isRequestAllowed(allBut('voice.ops.manage'), 'POST', group, { actAs: true })).toBe(false);
      }
    }
  });

  it('needs voice.billing.manage too when the operator makes a billing change as an organization (14.9)', () => {
    expect(isRequestAllowed(['voice.ops.manage'], 'POST', 'numbers', { actAs: true })).toBe(false);
    expect(isRequestAllowed(['voice.ops.manage', 'voice.billing.manage'], 'POST', 'numbers', { actAs: true })).toBe(
      true,
    );
    expect(isRequestAllowed(['voice.ops.read'], 'GET', 'numbers', { actAs: true })).toBe(true);
    expect(isRequestAllowed(['voice.ops.manage'], 'PATCH', 'agents', { actAs: true })).toBe(true);
  });

  it('is refused to a token without an ops key, whatever organization keys it holds', () => {
    for (const group of V1_GROUPS) {
      for (const method of METHODS) expect(isRequestAllowed(ORG_KEYS, method, group, { actAs: true })).toBe(false);
    }
  });

  it('is refused on /v1/ops, on credentials and on enrolments, and reads billing without changing it', () => {
    for (const group of OPS_GROUPS) {
      for (const method of METHODS) expect(requiredScope(method, group, { actAs: true })).toBeNull();
    }
    expect(V1_GROUPS.filter((group) => ROUTE_SCOPES[group].actAs === 'refused')).toEqual(['enrolments', 'credentials']);
    for (const group of BILLING_GROUPS) {
      expect(ROUTE_SCOPES[group].actAs).toBe('read_only');
      for (const method of WRITE_METHODS) {
        expect(isRequestAllowed([...VOICE_PERMISSIONS], method, group, { actAs: true })).toBe(false);
      }
    }
    expect(isRequestAllowed(['voice.ops.read'], 'GET', 'billing.account', { actAs: true })).toBe(true);
  });

  it('lets an operator only stop or restrict outbound calling, and add or correct contacts (review item 45)', () => {
    const outboundGroups: readonly RouteGroup[] = ['contacts', 'consents', 'do_not_call', 'call_tasks', 'campaigns'];
    const listed = new Set([
      'POST /v1/contacts',
      'PATCH /v1/contacts/{id}',
      'POST /v1/contacts/{id}/block',
      'PUT /v1/contacts/{id}/pin',
      'DELETE /v1/contacts/{id}/pin',
      'POST /v1/do-not-call',
      'POST /v1/call-tasks/{id}/cancel',
      'POST /v1/campaigns/{id}/pause',
      'POST /v1/campaigns/{id}/cancel',
    ]);
    let checked = 0;
    for (const [method, path, group] of ENDPOINTS) {
      if (!outboundGroups.includes(group)) continue;
      const allowed = isReadMethod(method) || listed.has(`${method} ${path}`);
      const concrete = path.replaceAll('{id}', 'con_1');
      for (const asked of [path, concrete, `${concrete}/`, `${concrete}?force=true`]) {
        expect(isRequestAllowed(['voice.ops.manage'], method, group, { actAs: true, path: asked })).toBe(allowed);
      }
      // The organization's own people keep every endpoint.
      expect(isRequestAllowed(['voice.outbound.manage'], method, group, { path })).toBe(true);
      if (!isReadMethod(method)) {
        expect(isRequestAllowed(['voice.ops.read'], method, group, { actAs: true, path })).toBe(false);
        // Without the path, the write can't be found in the list, so it is refused.
        expect(isRequestAllowed(['voice.ops.manage'], method, group, { actAs: true })).toBe(false);
      }
      checked += 1;
    }
    expect(checked).toBe(25);
    expect(V1_GROUPS.filter((group) => ROUTE_SCOPES[group].actAs === 'listed_writes')).toEqual(
      Object.keys(ACT_AS_WRITES),
    );
    const listedEndpoints = Object.entries(ACT_AS_WRITES).flatMap(([group, endpoints]) =>
      (endpoints ?? []).map((endpoint) => `${endpoint.method} ${endpoint.path} ${group}`),
    );
    expect(listedEndpoints).toHaveLength(listed.size);
    for (const entry of listedEndpoints) {
      expect(ENDPOINTS.some(([method, path, group]) => `${method} ${path} ${group}` === entry)).toBe(true);
    }
    // A listed template matches only a whole path, and only its own method.
    for (const [method, path, group] of [
      ['POST', '/v1/contacts/con_1/unblock', 'contacts'],
      ['DELETE', '/v1/contacts/con_1', 'contacts'],
      ['PUT', '/v1/contacts/con_1', 'contacts'],
      ['POST', '/v1/contacts/con_1/block/extra', 'contacts'],
      ['DELETE', '/v1/do-not-call', 'do_not_call'],
      ['POST', '/v1/call-tasks', 'call_tasks'],
      ['POST', '/v1/call-tasks//cancel', 'call_tasks'],
      ['POST', '/v1/campaigns/cmp_1/start', 'campaigns'],
      ['POST', '/v1/campaigns/cmp_1/contacts', 'campaigns'],
    ] as const) {
      expect(isRequestAllowed(['voice.ops.manage'], method, group, { actAs: true, path })).toBe(false);
    }
  });

  it('keeps consents and webhooks read-only for an operator (review item 45)', () => {
    for (const group of ['consents', 'webhooks'] as const) {
      expect(ROUTE_SCOPES[group].actAs).toBe('read_only');
      expect(isRequestAllowed(['voice.ops.read'], 'GET', group, { actAs: true })).toBe(true);
      for (const method of WRITE_METHODS) {
        expect(isRequestAllowed([...VOICE_PERMISSIONS], method, group, { actAs: true, path: '/v1/webhooks' })).toBe(
          false,
        );
      }
    }
  });

  it('changes nothing without the header', () => {
    for (const group of ROUTE_GROUPS) {
      for (const method of METHODS) {
        expect(requiredScope(method, group)).toEqual(requiredScope(method, group, { actAs: false }));
        expect(requiredScope(method, group)).toEqual(requiredScope(method, group, { path: '/v1/contacts' }));
      }
    }
  });
});

describe('scopeSatisfies and isRequestAllowed', () => {
  it('applies token, any and all, and fails closed', () => {
    expect(scopeSatisfies([], { kind: 'token' })).toBe(true);
    expect(
      scopeSatisfies(['voice.calls.read'], { kind: 'any', permissions: ['voice.calls.read', 'voice.ops.read'] }),
    ).toBe(true);
    expect(scopeSatisfies(['voice.agents.manage'], { kind: 'any', permissions: ['voice.calls.read'] })).toBe(false);
    expect(
      scopeSatisfies(['voice.calls.read'], { kind: 'all', permissions: ['voice.calls.read', 'voice.agents.manage'] }),
    ).toBe(false);
    expect(
      scopeSatisfies(['voice.agents.manage', 'voice.calls.read'], {
        kind: 'all',
        permissions: ['voice.calls.read', 'voice.agents.manage'],
      }),
    ).toBe(true);
    expect(scopeSatisfies([...VOICE_PERMISSIONS], { kind: 'any', permissions: [] })).toBe(false);
    expect(scopeSatisfies([...VOICE_PERMISSIONS], { kind: 'all', permissions: [] })).toBe(false);
    expect(scopeSatisfies([...VOICE_PERMISSIONS], null)).toBe(false);
  });

  it('treats GET and HEAD as reads and every other method as a write', () => {
    expect(METHODS.filter(isReadMethod)).toEqual(['GET', 'HEAD']);
    expect(requiredScope('HEAD', 'calls')).toEqual(ROUTE_SCOPES.calls.read);
    expect(requiredScope('POST', 'knowledge')).toEqual(ROUTE_SCOPES.knowledge.write);
  });
});

describe('routeGroupForPath', () => {
  it('ignores the query, the fragment and trailing slashes', () => {
    expect(routeGroupForPath('/v1/calls?direction=inbound&outcome=answered')).toBe('calls');
    expect(routeGroupForPath('/v1/calls/')).toBe('calls');
    expect(routeGroupForPath('/v1/calls#top')).toBe('calls');
    expect(routeGroupForPath('/v1/ops/usage?period=2026-11&org=org_1')).toBe('ops.usage');
  });

  it('reads a path with a long run of slashes in linear time', () => {
    const run = '/'.repeat(50_000);
    expect(routeGroupForPath(`/v1/calls${run}`)).toBe('calls');
    expect(routeGroupForPath(`${run}x`)).toBeNull();
    expect(routeGroupForPath(`/v1/calls${run}x`)).toBe('calls');
  });

  it('takes the longest template, whole segments only', () => {
    expect(routeGroupForPath('/v1/ops/calls')).toBe('ops.calls');
    expect(routeGroupForPath('/v1/ops/calls/call_1/hangup')).toBe('ops.calls');
    expect(routeGroupForPath('/v1/contacts/con_8h2/consents')).toBe('consents');
    expect(routeGroupForPath('/v1/contacts/con_8h2')).toBe('contacts');
    expect(routeGroupForPath('/v1/contacts/con_8h2/block')).toBe('contacts');
    expect(routeGroupForPath('/v1/ops/billing/accounts/org_1/managed')).toBe('ops.billing.accounts');
    expect(routeGroupForPath('/v1/callsx')).toBeNull();
    expect(routeGroupForPath('/v1/ops/billing')).toBeNull();
  });

  it('knows no group for a path outside 10.4 and 14.6', () => {
    for (const path of [
      '',
      '/',
      '/v1',
      '/v1/ops',
      '/v1/billing',
      '/v2/calls',
      '/api/v1/users',
      '/hooks/billing/stripe',
    ]) {
      expect(routeGroupForPath(path)).toBeNull();
    }
  });
});

describe('streamEventRouteGroup (12 "Events stream")', () => {
  it('maps each event to the group whose read rule decides', () => {
    expect(streamEventRouteGroup('call.ended')).toBe('calls');
    expect(streamEventRouteGroup('call_task.skipped')).toBe('call_tasks');
    expect(streamEventRouteGroup('message.created')).toBe('messages');
    expect(streamEventRouteGroup('appointment.cancelled')).toBe('appointments');
    expect(streamEventRouteGroup('campaign.completed')).toBe('campaigns');
    expect(streamEventRouteGroup('knowledge_document.ready')).toBe('knowledge');
    expect(streamEventRouteGroup('consent.changed')).toBe('consents');
    expect(streamEventRouteGroup('credential.invalid')).toBe('credentials');
    expect(streamEventRouteGroup('billing.past_due')).toBe('billing.account');
  });

  it('sends no operator event and no unknown name to an organization', () => {
    for (const name of [
      'vendor.failover',
      'job.dead',
      'search_index.progress',
      'unknown.x',
      'toString.x',
      '__proto__.x',
      '',
    ]) {
      expect(streamEventRouteGroup(name)).toBeNull();
    }
  });

  it('covers the event catalog: each event the organization stream sends has a readable group', () => {
    expect(ORG_STREAM_EVENT_TYPES.length).toBeGreaterThan(0);
    for (const type of ORG_STREAM_EVENT_TYPES) {
      const group = streamEventRouteGroup(type);
      if (group === null) throw new Error(`${type} has no route group, so no organization token may receive it`);
      expect(ROUTE_SCOPES[group].api).toBe('v1');
      expect(ROUTE_SCOPES[group].read).not.toBeNull();
    }
    for (const type of EVENT_TYPES) {
      if (!isOrgEventType(type)) expect(streamEventRouteGroup(type)).toBeNull();
    }
  });
});
