// The routes a call reaches (10.1 webhooks, 10.3 tools), declared with `defineCallRoute`. W1-SETUP
// implements every webhook, the engines' and the carriers', through the adapters' verifyWebhook,
// parseIncoming, parseEvents and handleWebhook (briefs QUESTIONS.md Q18); a vendor whose adapter
// comes in phase 3 is answered as an unknown route token until then. W1-TOOLS implements /mcp and
// /tools/{name}. Until then each answers 501.

import { z } from '@hono/zod-openapi';
import { defineCallRoute, RouteTokenParamSchema, ToolNameParamSchema } from '../call-routes.ts';

/** ElevenLabs sends a call's audio in its post-call webhook, base64 in the JSON body (api-kit QUESTIONS.md Q15). */
export const ELEVENLABS_HOOK_BODY_LIMIT_BYTES = 32_000_000;

const handled = (description: string) => ({ 200: { description } });

export const openAiHook = defineCallRoute(
  { kind: 'hook' },
  {
    method: 'post',
    path: '/hooks/openai/{routeToken}',
    operationId: 'openAiHook',
    tags: ['Webhooks'],
    summary: 'OpenAI webhook',
    description:
      '`live.transport.incoming` for inbound calls and Out-B bridges (10.1), signed with the webhook secret of the credential the route token names. Call setup accepts or rejects the call through the vendor API.',
    request: { params: z.object({ routeToken: RouteTokenParamSchema }) },
    responses: handled('Handled.'),
  },
);

export const twilioHook = defineCallRoute(
  { kind: 'hook' },
  {
    method: 'post',
    path: '/hooks/twilio/{routeToken}/{kind}',
    operationId: 'twilioHook',
    tags: ['Webhooks'],
    summary: 'Twilio webhook',
    description:
      "Texts, call status, answering machine detection (10.1) and the key pressed on a code call, signed with the account's auth token.",
    request: {
      params: z.object({
        routeToken: RouteTokenParamSchema,
        kind: z.enum(['sms', 'call-status', 'amd', 'code-key']).meta({ description: 'What the webhook reports.' }),
      }),
    },
    responses: handled('Handled. The body is TwiML where Twilio expects some, and empty otherwise.'),
  },
);

export const ultravoxHook = defineCallRoute(
  { kind: 'hook' },
  {
    method: 'post',
    path: '/hooks/ultravox/{routeToken}',
    operationId: 'ultravoxHook',
    tags: ['Webhooks'],
    summary: 'Ultravox webhook',
    description: "The incoming call's plan, and call events (10.1).",
    request: { params: z.object({ routeToken: RouteTokenParamSchema }) },
    responses: {
      ...handled('Handled. For an incoming call, the body is its plan.'),
      503: { description: 'Not on this engine now: the call passes on to the next (6.2).' },
    },
  },
);

export const elevenLabsHook = defineCallRoute(
  { kind: 'hook', bodyLimitBytes: ELEVENLABS_HOOK_BODY_LIMIT_BYTES },
  {
    method: 'post',
    path: '/hooks/elevenlabs/{routeToken}/{kind}',
    operationId: 'elevenLabsHook',
    tags: ['Webhooks'],
    summary: 'ElevenLabs webhook',
    description: 'Conversation initiation, and the post-call transcript and audio (10.1).',
    request: {
      params: z.object({
        routeToken: RouteTokenParamSchema,
        kind: z.enum(['initiation', 'post-call']).meta({ description: 'What the webhook reports.' }),
      }),
    },
    responses: {
      ...handled('Handled. For a conversation initiation, the body is its client data.'),
      503: { description: 'Not on this engine now: the call passes on to the next (6.2).' },
    },
  },
);

export const telnyxHook = defineCallRoute(
  { kind: 'hook' },
  {
    method: 'post',
    path: '/hooks/telnyx/{routeToken}/{kind}',
    operationId: 'telnyxHook',
    tags: ['Webhooks'],
    summary: 'Telnyx webhook',
    description: 'Texts, Call Control events and answering machine detection (10.1).',
    request: {
      params: z.object({
        routeToken: RouteTokenParamSchema,
        kind: z.enum(['sms', 'call-control', 'amd']).meta({ description: 'What the webhook reports.' }),
      }),
    },
    responses: handled('Handled.'),
  },
);

export const chatChannelHook = defineCallRoute(
  { kind: 'hook', bodyLimitBytes: 262_144 },
  {
    method: 'post',
    path: '/hooks/chat/{routeToken}',
    operationId: 'chatChannelHook',
    tags: ['Webhooks'],
    summary: 'What somebody wrote in a messaging app',
    description:
      "A message to an account an organization connected to its text chat (21.7), checked with that connection's secret. It is stored before the answer; the reply goes out by itself (modules/chat/service).",
    request: { params: z.object({ routeToken: RouteTokenParamSchema }) },
    responses: handled('Stored, or nothing the chat answers.'),
  },
);

/** A mail with its attachments, base64 in the JSON body: 25 MB of attachments take about 34 MB. */
export const EMAIL_HOOK_BODY_LIMIT_BYTES = 36_000_000;

export const emailInboundHook = defineCallRoute(
  { kind: 'hook', bodyLimitBytes: EMAIL_HOOK_BODY_LIMIT_BYTES },
  {
    method: 'post',
    path: '/hooks/email/{routeToken}',
    operationId: 'emailInboundHook',
    tags: ['Webhooks'],
    summary: 'A mail to a mailbox, or a bounce',
    description:
      "A mail to the mailbox the route token names, as a provider-neutral JSON the receiving mail service posts, with `Authorization: Bearer` Voice's inbound secret (EMAIL_INBOUND_SECRET). Also a bounce or a complaint about a mail the mailbox sent. Stored before the answer; a repeated mail is answered as stored, and a body that isn't such a mail is a 422 (modules/email/service).",
    request: { params: z.object({ routeToken: RouteTokenParamSchema }) },
    responses: handled('Stored, a repeat of a mail stored before, or a mail the mailbox no longer takes.'),
  },
);

export const billingHook = defineCallRoute(
  { kind: 'hook' },
  {
    method: 'post',
    path: '/hooks/billing/{provider}',
    operationId: 'billingHook',
    tags: ['Webhooks'],
    summary: "A payment provider's message",
    description:
      "Something about a purchase, a renewal, a refund or a dispute changed (docs/design/billing-design.md, sections 5 and 8), signed with the provider's own webhook secret. It is stored once before the answer, without personal details; a job then asks the provider for the record it names. A provider that isn't set up here is a 404.",
    request: {
      params: z.object({
        provider: z
          .string()
          .regex(/^[a-z]{1,40}$/)
          .meta({ description: 'The payment provider, such as the one a purchase was made at.' }),
      }),
    },
    responses: handled('Stored, a repeat of a message stored before, or one about nothing we follow.'),
  },
);

export const mcpTools = defineCallRoute(
  { kind: 'tool' },
  {
    method: 'post',
    path: '/mcp',
    operationId: 'mcpTools',
    tags: ['Tools'],
    summary: 'Tools over MCP',
    description:
      "The call's tools as an MCP server (Streamable HTTP, a new server per request), with the call token as the bearer (6.3, 10.3).",
    responses: {
      200: { description: 'The JSON-RPC answer, as JSON or as an event stream.' },
      202: { description: 'A notification, accepted: nothing to answer.' },
    },
  },
);

export const runTool = defineCallRoute(
  { kind: 'tool' },
  {
    method: 'post',
    path: '/tools/{name}',
    operationId: 'runTool',
    tags: ['Tools'],
    summary: 'Run a tool',
    description:
      "One tool over HTTPS, for engines that call tools that way (10.3), with the call token as the bearer. The body is the tool's input.",
    request: { params: z.object({ name: ToolNameParamSchema }) },
    responses: handled("The tool's answer: its output, or the error the agent reads."),
  },
);

/** Every call route, for the app (app.ts). */
export const CALL_ROUTE_CATALOG = [
  openAiHook,
  twilioHook,
  ultravoxHook,
  elevenLabsHook,
  telnyxHook,
  chatChannelHook,
  emailInboundHook,
  billingHook,
  mcpTools,
  runTool,
] as const;
