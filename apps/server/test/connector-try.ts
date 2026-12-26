// A Voice to try the connectors against, with made-up people and vendors (connector-stack.ts):
//
//   DATABASE_URL=postgres://postgres@localhost:5432/postgres bun apps/server/test/connector-try.ts
//
// It prints the address and a token for each connector, for an MCP client that takes a header, such as
// `claude mcp add --transport http voice <address> --header "Authorization: Bearer <token>"`. Nothing
// leaves this computer: no call is placed, no email sent, no number bought. Ctrl+C ends it and drops
// its database. The real sign-in, on the kit's page, is tried on the prototype (packages/connector/runbook.md).

import { createTestDatabase } from '@devresponse/voice-db/testing';
import { keepPlatformTrunks } from '../src/platform-trunk.ts';
import { startServer } from '../src/server.ts';
import { asUi, OPERATOR_ORG, ORG_PERMISSIONS, seedCall, startConnectorStack, visitorChat } from './connector-stack.ts';

const ORG = 'org_maple_dental';
const SECOND_ORG = 'org_birch_clinic';
const DAY_SECONDS = 86_400;

const database = await createTestDatabase();
const stack = await startConnectorStack(database.url);
await keepPlatformTrunks(stack.runner, 'voice-connector-try');
await database.seedOrg(ORG, { name: 'Maple Dental', timezone: 'America/Toronto' });
await database.seedOrg(SECOND_ORG, { name: 'Birch Clinic', timezone: 'America/Vancouver' });

const operator = stack.kit.person([
  { id: OPERATOR_ORG, name: 'Operator', permissions: ['voice.ops.read', 'voice.ops.manage', 'voice.billing.manage'] },
]);
const person = stack.kit.person([
  { id: ORG, name: 'Maple Dental', permissions: ORG_PERMISSIONS },
  { id: SECOND_ORG, name: 'Birch Clinic', permissions: ORG_PERMISSIONS },
]);
const maple = (method: string, path: string, body: unknown) => asUi(stack, person, ORG, method, path, body);
await asUi(stack, operator, OPERATOR_ORG, 'PUT', `/v1/ops/billing/accounts/${ORG}/managed`, {
  allowances: { voice_minutes: 1000, text_segments: 50, transfers: 5, phone_numbers: 2 },
});
const agent = await maple('POST', '/v1/agents', {
  name: 'Front desk',
  languages: ['en-CA'],
  voices: { 'gpt-live': 'marin' },
  greeting: { text: 'Thanks for calling Maple Dental.' },
});
await seedCall(database.db, ORG, agent.id, 'call_try_1');
await seedCall(database.db, ORG, agent.id, 'call_try_long', {
  turns: Array.from({ length: 700 }, (_, at) => [
    at % 2 === 0 ? 'agent' : 'caller',
    `Line ${at + 1}: we talked about the appointment, the price of a cleaning and where to park.`,
  ]),
});
const widget = await maple('POST', '/v1/chat/widgets', { name: 'Website', answer_level: 'instant' });
await visitorChat(stack, widget.key, 'Do you take new patients?');

const server = await startServer({ role: 'edge', port: 0, host: '127.0.0.1', fetch: stack.fetch });
const token = (who: typeof person, path: string) => stack.kit.appToken(who, { path, lifetime: DAY_SECONDS });
console.log(
  JSON.stringify({
    voice: { url: `http://127.0.0.1:${server.port}/mcp/voice`, token: await token(person, '/mcp/voice') },
    operator: {
      url: `http://127.0.0.1:${server.port}/mcp/operator`,
      token: await token(operator, '/mcp/operator'),
    },
  }),
);

const stop = async () => {
  await server.close();
  await stack.stop();
  await database.dispose();
  process.exit(0);
};
process.once('SIGINT', () => void stop());
process.once('SIGTERM', () => void stop());
