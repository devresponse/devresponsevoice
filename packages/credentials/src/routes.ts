// /v1/credentials and /v1/ops/credentials (design 10.4, 7.5 "Access"). The catalog's own route
// objects carry the schemas and scopes: `voice.credentials.manage`, never under `DR-Act-As`
// (contracts Q51), and the operator's keys for /v1/ops. Responses show no secret beyond its last 4
// characters (`secret_last4`).

import { calls, createRouter, decodeCursor, encodeCursor, opsPlatform, services } from '@devresponse/voice-api-kit';
import { DomainError, type Vendor } from '@devresponse/voice-contracts';
import { NO_SPACE_PATTERN, PROJECT_ID_PATTERN, WEBHOOK_SECRET_PATTERN } from './codec.ts';
import { orgCredentials } from './context.ts';

export const routes = createRouter();

routes.openapi(calls.listCredentials, async (c) => {
  const items = await orgCredentials(services(c)).list(c.get('orgId'));
  return c.json({ items }, 200);
});

routes.openapi(calls.putOpenAiCredential, async (c) => {
  const body = c.req.valid('json');
  const orgId = c.get('orgId');
  if (body.project_id === undefined) {
    // The project ID is part of the organization's own trunk's SIP address (7.5 "Trunks"; QUESTIONS.md Q9).
    throw new DomainError('invalid_input', 'project_id is required: calls reach your OpenAI project through it.');
  }
  // The same form as the operator's own (env.ts): it goes into a SIP address, so no `@`, `;` or space.
  if (!PROJECT_ID_PATTERN.test(body.project_id)) {
    throw new DomainError('invalid_input', 'project_id is proj_ followed by letters and digits.');
  }
  if (!NO_SPACE_PATTERN.test(body.api_key)) throw new DomainError('invalid_input', 'api_key has no spaces.');
  // The project webhook's secret (7.5 "Webhooks"; QUESTIONS.md Q10): left out, the saved one stays.
  if (body.webhook_secret !== undefined && !WEBHOOK_SECRET_PATTERN.test(body.webhook_secret)) {
    throw new DomainError('invalid_input', "webhook_secret is the webhook's whsec_ signing secret, with no spaces.");
  }
  const service = orgCredentials(services(c));
  await service.save({
    orgId,
    vendor: 'openai',
    apiKey: body.api_key,
    projectId: body.project_id,
    ...(body.webhook_secret === undefined ? {} : { webhookSecret: body.webhook_secret }),
  });
  return c.json(await service.view(orgId, 'openai'), 200);
});

routes.openapi(calls.putTwilioCredential, async (c) => {
  const body = c.req.valid('json');
  const orgId = c.get('orgId');
  if (!/^AC[0-9a-fA-F]{32}$/.test(body.account_sid)) {
    throw new DomainError('invalid_input', 'account_sid is AC followed by 32 hexadecimal digits.');
  }
  if (!NO_SPACE_PATTERN.test(body.auth_token)) throw new DomainError('invalid_input', 'auth_token has no spaces.');
  const service = orgCredentials(services(c));
  // The API takes the account SID and auth token only, so they serve as the API key pair too:
  // Twilio accepts both pairs alike (QUESTIONS.md Q8).
  await service.save({
    orgId,
    vendor: 'twilio',
    accountSid: body.account_sid,
    apiKeySid: body.account_sid,
    apiKeySecret: body.auth_token,
    authToken: body.auth_token,
  });
  return c.json(await service.view(orgId, 'twilio'), 200);
});

routes.openapi(calls.verifyCredential, async (c) => {
  const { vendor } = c.req.valid('param');
  const orgId = c.get('orgId');
  const service = orgCredentials(services(c));
  const id = await service.currentId(orgId, vendor);
  if (id === null) throw noOwnCredential(vendor);
  await service.recheck(id);
  return c.json(await service.view(orgId, vendor), 200);
});

routes.openapi(calls.deleteCredential, async (c) => {
  const { vendor } = c.req.valid('param');
  // Idempotent: removing what isn't there leaves the organization on the default, as asked.
  await orgCredentials(services(c)).remove(c.get('orgId'), vendor);
  return c.body(null, 204);
});

routes.openapi(opsPlatform.listOpsCredentials, async (c) => {
  const query = c.req.valid('query');
  const after = query.cursor === undefined ? undefined : decodeCursor(query.cursor).id;
  const page = await orgCredentials(services(c)).listOps({
    limit: query.limit,
    ...(query.status === undefined ? {} : { status: query.status }),
    ...(typeof after === 'string' ? { after } : {}),
  });
  return c.json({ items: page.items, next_cursor: page.next === null ? null : encodeCursor({ id: page.next }) }, 200);
});

routes.openapi(opsPlatform.recheckOpsCredential, async (c) => {
  const { id } = c.req.valid('param');
  const service = orgCredentials(services(c));
  if ((await service.recheck(id)) === null) throw new DomainError('not_found', `No organization credential ${id}.`);
  const view = await service.opsView(id);
  if (view === null) throw new DomainError('not_found', `No organization credential ${id}.`);
  return c.json(view, 200);
});

function noOwnCredential(vendor: Vendor): DomainError {
  return new DomainError(
    'not_found',
    `The organization has no ${vendor} credential of its own; calls use the default.`,
  );
}
