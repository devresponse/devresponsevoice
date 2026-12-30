// 10.4 "Organization", "Agents", "Facts" and "Staff and availability". Fields follow design 8 (`orgs`,
// `agents`, `org_facts`, `staff`, `availability_rules`).

import { NonNegativeMoneyJsonSchema, ServiceBookingSchema, WeekdaySchema } from '@devresponse/voice-contracts';
import { z } from '@hono/zod-openapi';
import { PageQuerySchema, pageSchema } from '../../paging.ts';
import { defineRoute, emptyResponse, jsonResponse } from '../../route.ts';
import { E164, Id, IdParams, Language, LocalDate, LocalTime, Stamps, Timestamp, TimeZone, text } from '../shared.ts';

// Organization ------------------------------------------------------------------------------------

const CallingWindowSchema = z
  .object({
    weekday_start: LocalTime,
    weekday_end: LocalTime,
    weekend_start: LocalTime,
    weekend_end: LocalTime,
  })
  .meta({
    id: 'CallingWindow',
    description: "When outbound calls may start, in the callee's local time; never wider than the law allows (11.2).",
  });

const OutboundCapsSchema = z
  .object({
    calls_at_once: z.number().int().min(0),
    calls_per_day: z.number().int().min(0),
    share_of_included_minutes: z
      .number()
      .min(0)
      .max(1)
      .meta({ description: "At most this share of the plan's included minutes goes to outbound calls." }),
  })
  .meta({ id: 'OutboundCaps' });

const OrgOutboundSchema = z
  .object({
    enabled: z
      .boolean()
      .meta({ description: 'Outbound calling is on: the terms are accepted and the operator allows it.' }),
    window: CallingWindowSchema,
    caps: OutboundCapsSchema,
    voicemail: z
      .object({ leave_message: z.boolean() })
      .meta({ description: 'Whether outbound calls leave a voicemail.' }),
    route_order: z.array(Id).meta({ description: 'The outbound routes to try, first to last.' }),
    auto_callback: z.boolean().meta({ description: 'Callbacks callers ask for run on their own (OUT-8).' }),
  })
  .meta({ id: 'OrgOutbound' });

const SafetyNetModeSchema = z.enum(['forward', 'voicemail', 'message']).meta({ id: 'SafetyNetMode' });

const RetentionSchema = z
  .object({
    recordings_days: z.number().int().min(1),
    transcripts_years: z.number().int().min(1),
  })
  .meta({ id: 'Retention' });

export const OrgSchema = z
  .object({
    id: Id.meta({ description: "The kit's organization ID, unchanged." }),
    name: z.string(),
    timezone: TimeZone,
    locale: Language,
    outbound: OrgOutboundSchema,
    backup_number: E164.nullable().meta({
      description: "Where the safety net forwards calls when Voice can't answer.",
    }),
    safety_net_mode: SafetyNetModeSchema,
    retention: RetentionSchema,
    ...Stamps,
  })
  .meta({ id: 'Org' });

export const OrgPatchSchema = z
  .object({
    timezone: TimeZone.optional(),
    locale: Language.optional(),
    outbound: z
      .object({
        window: CallingWindowSchema.partial().optional(),
        caps: OutboundCapsSchema.partial().optional(),
        voicemail: z.object({ leave_message: z.boolean() }).optional(),
        route_order: z.array(Id).optional(),
        auto_callback: z.boolean().optional(),
      })
      .optional(),
    backup_number: E164.nullable().optional(),
    safety_net_mode: SafetyNetModeSchema.optional(),
    retention: RetentionSchema.partial().optional(),
  })
  .meta({ id: 'OrgPatch' });

export const getOrg = defineRoute(
  { group: 'org' },
  {
    method: 'get',
    path: '/v1/org',
    operationId: 'getOrg',
    tags: ['Organization'],
    summary: "The organization's Voice settings",
    responses: { 200: jsonResponse(OrgSchema, 'The organization.') },
  },
);

export const patchOrg = defineRoute(
  { group: 'org' },
  {
    method: 'patch',
    path: '/v1/org',
    operationId: 'patchOrg',
    tags: ['Organization'],
    summary: "Change the organization's Voice settings",
    description:
      'Needs voice.agents.manage and voice.outbound.manage. With DR-Act-As, a change to an outbound setting is refused (contracts Q242).',
    request: { body: { content: { 'application/json': { schema: OrgPatchSchema } }, required: true } },
    responses: { 200: jsonResponse(OrgSchema, 'The organization as changed.') },
  },
);

// Agents -----------------------------------------------------------------------------------------

const TransferTargetSchema = z
  .object({ name: text(100), phone: E164 })
  .meta({ id: 'TransferTarget', description: 'A person or line the agent may transfer a caller to.' });

const GreetingSchema = z
  .object({
    text: text(1000).nullable().meta({ description: "Spoken after the platform's fixed notice (IN-1)." }),
    upload_id: Id.nullable().meta({ description: 'A ready `greeting` upload, played instead of the text.' }),
  })
  .meta({ id: 'Greeting' });

export const AgentSchema = z
  .object({
    id: Id,
    name: z.string(),
    voices: z.record(z.string(), z.string()).meta({ description: 'The voice to use on each engine, by engine.' }),
    languages: z.array(Language).min(1),
    greeting: GreetingSchema,
    instructions: z.string().nullable().meta({ description: "Extra instructions added to the platform's own." }),
    transfer_targets: z.array(TransferTargetSchema),
    paused: z.boolean().meta({
      description:
        "The plan allows fewer agents than there are, and this one is past the limit: the organization's first agent answers in its place. The oldest agents keep working.",
    }),
    ...Stamps,
  })
  .meta({ id: 'Agent' });

export const AgentCreateSchema = z
  .object({
    name: text(100),
    voices: z.record(z.string(), z.string()).optional(),
    languages: z.array(Language).min(1),
    greeting: GreetingSchema.partial().optional(),
    instructions: text(10_000).nullable().optional(),
    transfer_targets: z.array(TransferTargetSchema).max(20).optional(),
  })
  .meta({ id: 'AgentCreate' });

export const AgentPatchSchema = AgentCreateSchema.partial().meta({ id: 'AgentPatch' });

export const listAgents = defineRoute(
  { group: 'agents' },
  {
    method: 'get',
    path: '/v1/agents',
    operationId: 'listAgents',
    tags: ['Agents'],
    summary: 'List agents',
    request: { query: PageQuerySchema },
    responses: { 200: jsonResponse(pageSchema(AgentSchema, 'Agent'), 'A page of agents.') },
  },
);

export const createAgent = defineRoute(
  { group: 'agents' },
  {
    method: 'post',
    path: '/v1/agents',
    operationId: 'createAgent',
    tags: ['Agents'],
    summary: 'Create an agent',
    request: { body: { content: { 'application/json': { schema: AgentCreateSchema } }, required: true } },
    responses: { 201: jsonResponse(AgentSchema, 'The agent.') },
  },
);

export const getAgent = defineRoute(
  { group: 'agents' },
  {
    method: 'get',
    path: '/v1/agents/{id}',
    operationId: 'getAgent',
    tags: ['Agents'],
    summary: 'Get an agent',
    request: { params: IdParams },
    responses: { 200: jsonResponse(AgentSchema, 'The agent.') },
  },
);

export const patchAgent = defineRoute(
  { group: 'agents', ifMatch: true },
  {
    method: 'patch',
    path: '/v1/agents/{id}',
    operationId: 'patchAgent',
    tags: ['Agents'],
    summary: 'Change an agent',
    description: "A greeting `upload_id` attaches the upload and queues its conversion to the engine's format (10.9).",
    request: {
      params: IdParams,
      body: { content: { 'application/json': { schema: AgentPatchSchema } }, required: true },
    },
    responses: { 200: jsonResponse(AgentSchema, 'The agent as changed.') },
  },
);

export const deleteAgent = defineRoute(
  { group: 'agents', ifMatch: true },
  {
    method: 'delete',
    path: '/v1/agents/{id}',
    operationId: 'deleteAgent',
    tags: ['Agents'],
    summary: 'Delete an agent',
    request: { params: IdParams },
    responses: { 204: emptyResponse('Deleted.') },
  },
);

// Facts (IN-2) -------------------------------------------------------------------------------------

const OpeningHoursSchema = z
  .object({
    day: WeekdaySchema,
    opens: LocalTime,
    closes: LocalTime.meta({
      description:
        "When it closes, after `opens`. 00:00 means midnight at the end of `day`: a period from 18:00 to 00:00 runs to the end of the day, and one from 00:00 to 00:00 lasts the whole day. Hours past midnight continue in the next day's period from 00:00.",
    }),
  })
  .meta({ id: 'OpeningHours', description: 'One opening period of one weekday; a day may have several.' });

export const HoursSchema = z
  .object({ periods: z.array(OpeningHoursSchema), updated_at: Timestamp })
  .meta({ id: 'Hours' });

export const HoursPutSchema = z.object({ periods: z.array(OpeningHoursSchema).max(100) }).meta({ id: 'HoursPut' });

export const getHours = defineRoute(
  { group: 'facts' },
  {
    method: 'get',
    path: '/v1/hours',
    operationId: 'getHours',
    tags: ['Facts'],
    summary: 'The weekly opening hours',
    responses: { 200: jsonResponse(HoursSchema, 'The opening hours.') },
  },
);

export const putHours = defineRoute(
  { group: 'facts', ifMatch: true },
  {
    method: 'put',
    path: '/v1/hours',
    operationId: 'putHours',
    tags: ['Facts'],
    summary: 'Replace the weekly opening hours',
    request: { body: { content: { 'application/json': { schema: HoursPutSchema } }, required: true } },
    responses: { 200: jsonResponse(HoursSchema, 'The opening hours as replaced.') },
  },
);

export const ClosureSchema = z
  .object({ id: Id, starts_on: LocalDate, ends_on: LocalDate, reason: z.string().nullable(), ...Stamps })
  .meta({ id: 'Closure', description: 'Days the organization is closed, both dates included.' });
export const ClosureCreateSchema = z
  .object({ starts_on: LocalDate, ends_on: LocalDate, reason: text(200).nullable().optional() })
  .meta({ id: 'ClosureCreate' });

export const ServiceSchema = z
  .object({
    id: Id,
    name: z.string(),
    description: z.string().nullable(),
    duration_minutes: z.number().int().positive(),
    price: NonNegativeMoneyJsonSchema.nullable().meta({
      description: 'The price the agent gives callers; null when the service has no single price.',
    }),
    price_note: z.string().nullable().meta({
      description:
        'Words the agent gives about the price, such as "from $40" or "free consultation"; null when there are none.',
    }),
    booking: ServiceBookingSchema.meta({
      description: 'How callers book it: at once, as a request, or not by phone.',
    }),
    ...Stamps,
  })
  .meta({ id: 'Service' });
export const ServiceCreateSchema = z
  .object({
    name: text(100),
    description: text(1000).nullable().optional(),
    duration_minutes: z.number().int().min(1).max(1440),
    price: NonNegativeMoneyJsonSchema.nullable().optional().meta({
      description: 'The price the agent gives callers. Left out or null: no single price.',
    }),
    price_note: text(200).nullable().optional().meta({
      description: 'Words the agent gives about the price, such as "from $40". Left out or null: none.',
    }),
    booking: ServiceBookingSchema,
  })
  .meta({ id: 'ServiceCreate' });

export const FaqSchema = z.object({ id: Id, question: z.string(), answer: z.string(), ...Stamps }).meta({ id: 'Faq' });
export const FaqCreateSchema = z.object({ question: text(500), answer: text(4000) }).meta({ id: 'FaqCreate' });

// Staff and availability (IN-3; briefs QUESTIONS.md Q17) ------------------------------------------

export const StaffSchema = z.object({ id: Id, name: z.string(), ...Stamps }).meta({
  id: 'Staff',
  description: 'A person appointments are booked with, whom findOpenings and appointments name (`staff_id`).',
});
export const StaffCreateSchema = z.object({ name: text(120) }).meta({ id: 'StaffCreate' });

const SlotMinutes = z.number().int().min(1).max(1440);

export const AvailabilityRuleSchema = z
  .object({
    id: Id,
    staff_id: Id.nullable().meta({ description: 'Who the slots are with; null when the booking names nobody.' }),
    service_id: Id.nullable().meta({ description: 'The service the slots are for; null for every service.' }),
    day: WeekdaySchema,
    starts: LocalTime,
    ends: LocalTime.meta({
      description: 'When the window ends, after `starts`. 00:00 means midnight at the end of `day`.',
    }),
    valid_from: LocalDate.nullable().meta({ description: 'The first date the rule holds; null for no bound.' }),
    valid_to: LocalDate.nullable().meta({ description: 'The last date the rule holds, included; null for no bound.' }),
    slot_minutes: SlotMinutes.nullable().meta({
      description:
        'How long each slot is. Null: the duration of the service being booked, else one slot for the whole window.',
    }),
    ...Stamps,
  })
  .meta({
    id: 'AvailabilityRule',
    description:
      "A weekly window, in the organization's time zone, that the agent offers appointment slots from (IN-3). Closures close it on their days.",
  });
export const AvailabilityRuleCreateSchema = z
  .object({
    staff_id: Id.nullable().optional(),
    service_id: Id.nullable().optional(),
    day: WeekdaySchema,
    starts: LocalTime,
    ends: LocalTime,
    valid_from: LocalDate.nullable().optional(),
    valid_to: LocalDate.nullable().optional(),
    slot_minutes: SlotMinutes.nullable().optional(),
  })
  .meta({ id: 'AvailabilityRuleCreate' });

interface FactSpec {
  path: '/v1/closures' | '/v1/services' | '/v1/faqs' | '/v1/staff' | '/v1/availability-rules';
  one: string;
  many: string;
  tag: string;
  schema: z.ZodType;
  create: z.ZodObject;
  /** The OpenAPI tag; Facts unless given. */
  section?: string;
}

function factRoutes(spec: FactSpec) {
  const item = `${spec.path}/{id}`;
  const tags = [spec.section ?? 'Facts'];
  return {
    list: defineRoute(
      { group: 'facts' },
      {
        method: 'get',
        path: spec.path,
        operationId: `list${spec.many}`,
        tags,
        summary: `List ${spec.tag}`,
        request: { query: PageQuerySchema },
        responses: { 200: jsonResponse(pageSchema(spec.schema, spec.one), `A page of ${spec.tag}.`) },
      },
    ),
    create: defineRoute(
      { group: 'facts' },
      {
        method: 'post',
        path: spec.path,
        operationId: `create${spec.one}`,
        tags,
        summary: `Add to ${spec.tag}`,
        request: { body: { content: { 'application/json': { schema: spec.create } }, required: true } },
        responses: { 201: jsonResponse(spec.schema, 'Created.') },
      },
    ),
    get: defineRoute(
      { group: 'facts' },
      {
        method: 'get',
        path: item,
        operationId: `get${spec.one}`,
        tags,
        summary: `Get one of ${spec.tag}`,
        request: { params: IdParams },
        responses: { 200: jsonResponse(spec.schema, 'Found.') },
      },
    ),
    patch: defineRoute(
      { group: 'facts', ifMatch: true },
      {
        method: 'patch',
        path: item,
        operationId: `patch${spec.one}`,
        tags,
        summary: `Change one of ${spec.tag}`,
        request: {
          params: IdParams,
          body: {
            content: { 'application/json': { schema: spec.create.partial().meta({ id: `${spec.one}Patch` }) } },
            required: true,
          },
        },
        responses: { 200: jsonResponse(spec.schema, 'Changed.') },
      },
    ),
    delete: defineRoute(
      { group: 'facts', ifMatch: true },
      {
        method: 'delete',
        path: item,
        operationId: `delete${spec.one}`,
        tags,
        summary: `Remove one of ${spec.tag}`,
        request: { params: IdParams },
        responses: { 204: emptyResponse('Removed.') },
      },
    ),
  };
}

export const closures = factRoutes({
  path: '/v1/closures',
  one: 'Closure',
  many: 'Closures',
  tag: 'closures',
  schema: ClosureSchema,
  create: ClosureCreateSchema,
});
export const services = factRoutes({
  path: '/v1/services',
  one: 'Service',
  many: 'Services',
  tag: 'services',
  schema: ServiceSchema,
  create: ServiceCreateSchema,
});
export const faqs = factRoutes({
  path: '/v1/faqs',
  one: 'Faq',
  many: 'Faqs',
  tag: 'FAQs',
  schema: FaqSchema,
  create: FaqCreateSchema,
});
export const staff = factRoutes({
  path: '/v1/staff',
  one: 'Staff',
  many: 'Staff',
  tag: 'the staff',
  schema: StaffSchema,
  create: StaffCreateSchema,
  section: 'Staff and availability',
});
export const availabilityRules = factRoutes({
  path: '/v1/availability-rules',
  one: 'AvailabilityRule',
  many: 'AvailabilityRules',
  tag: 'availability rules',
  schema: AvailabilityRuleSchema,
  create: AvailabilityRuleCreateSchema,
  section: 'Staff and availability',
});

export const ORG_ROUTES = [
  getOrg,
  patchOrg,
  listAgents,
  createAgent,
  getAgent,
  patchAgent,
  deleteAgent,
  getHours,
  putHours,
  ...Object.values(closures),
  ...Object.values(services),
  ...Object.values(faqs),
  ...Object.values(staff),
  ...Object.values(availabilityRules),
] as const;
