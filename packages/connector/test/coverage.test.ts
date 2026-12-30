// Every operation of the API is in a tool, or is left out with a reason; and the tools stay within what
// an app such as Claude takes (design 10.11).

import { createApiApp, type KitTokenVerifier, routeKey } from '@devresponse/voice-api-kit';
import { createLogger } from '@devresponse/voice-core';
import { describe, expect, it } from '@devresponse/voice-testing';
import { createToolbox, instructions } from '../src/server.ts';
import {
  ADD_TEXT_DOCUMENT,
  CONFIRMED_OPERATIONS,
  CONNECTOR_TOOLS,
  HIDDEN_FIELDS,
  NOT_FOR_TOOLS,
  UI_ONLY,
} from '../src/tools.ts';

const api = createApiApp({
  verifier: { verify: async () => ({ ok: false, reason: 'invalid_token' }) } as unknown as KitTokenVerifier,
  routers: [],
  logger: createLogger({ write: () => {} }),
});
// As if every endpoint were built, so the sizes are those the connector will have.
const all = {
  ...api,
  document: api.document,
  implemented: { has: () => true } as unknown as typeof api.implemented,
};
const boxes = { organization: createToolbox('organization', all), operator: createToolbox('operator', all) };
const operations = [...boxes.organization.operations.values()];
const toolsOf = (kind: 'organization' | 'operator') =>
  CONNECTOR_TOOLS[kind].flatMap((tool) => tool.actions.map((action) => ({ action, tool })));
const inTools = [...toolsOf('organization'), ...toolsOf('operator')];

describe('the tools', () => {
  it('cover every operation of /v1 and /v1/ops, or say why not', () => {
    const known = new Set([
      ...inTools.map((one) => one.action),
      ...Object.keys(UI_ONLY),
      ...Object.keys(NOT_FOR_TOOLS),
    ]);
    expect(operations.map((one) => one.id).filter((id) => !known.has(id))).toEqual([]);
    const ids = new Set(operations.map((one) => one.id));
    const gone = [...known, ...CONFIRMED_OPERATIONS, ...Object.keys(HIDDEN_FIELDS)];
    expect(gone.filter((id) => id !== ADD_TEXT_DOCUMENT && !ids.has(id))).toEqual([]);
  });

  it('never run what only the Voice UI does, and keep the operator apart', () => {
    for (const { action, tool } of inTools) {
      expect(Object.keys(UI_ONLY)).not.toContain(action);
      expect(tool.actions).toContain(action);
    }
    const byId = new Map(operations.map((one) => [one.id, one]));
    for (const kind of ['organization', 'operator'] as const) {
      for (const { action } of toolsOf(kind)) {
        if (action === ADD_TEXT_DOCUMENT) continue;
        expect([action, byId.get(action)?.path.startsWith('/v1/ops/')]).toEqual([action, kind === 'operator']);
      }
    }
  });

  it('have each operation in one tool, and only reads in a read tool', () => {
    const names = inTools.map((one) => one.action);
    expect(names.filter((name, at) => names.indexOf(name) !== at)).toEqual([]);
    const byId = new Map(operations.map((one) => [one.id, one]));
    for (const { action, tool } of inTools) {
      if (tool.kind !== 'read') continue;
      // Searching what the agent knows is a POST, because its words are too private for an address.
      if (action === 'searchKnowledge') continue;
      expect([action, byId.get(action)?.method]).toEqual([action, 'GET']);
    }
  });

  it('take no field that holds a secret', () => {
    const secret = /secret|password|auth_token|api_key|^pin$|^key$/;
    for (const box of Object.values(boxes)) {
      for (const [name, tool] of box.tools) {
        const items = (tool.listing.inputSchema.properties as Record<string, { items: Record<string, unknown> }>).steps
          ?.items as { anyOf?: { properties: object }[]; properties?: object };
        const steps = items.anyOf ?? [items as { properties: object }];
        for (const { properties } of steps) {
          expect([name, Object.keys(properties).filter((field) => secret.test(field))]).toEqual([name, []]);
        }
      }
    }
  });

  it('are named and described as the apps ask, with the hints they read', () => {
    for (const box of Object.values(boxes)) {
      for (const { listing, definition } of box.tools.values()) {
        expect(listing.name).toMatch(/^[a-z][a-z_]{2,63}$/);
        expect(listing.title.length).toBeLessThan(60);
        expect(listing.description.length).toBeLessThan(700);
        expect(listing.annotations.readOnlyHint).toBe(definition.kind === 'read');
        if (definition.kind !== 'read') {
          expect(listing.annotations.destructiveHint).toBe(definition.kind === 'delete');
        }
        expect(listing.inputSchema.type).toBe('object');
      }
    }
  });

  it('leave room for the conversation', () => {
    const size = (kind: 'organization' | 'operator') =>
      JSON.stringify([...boxes[kind].tools.values()].map((tool) => tool.listing)).length;
    // About four characters a token: 22,000 and 8,750 tokens at most. The organization's budget grew from
    // 18,000 tokens when the unified inbox's tools came (Dec 29, 2026) and by 100 with the change of a
    // number's agent, and the operator's from 6,000 with the orders, invoices and refunds of every
    // customer, and the promo campaigns (Dec 30, 2026). The organization's grew by 1,400 with the QR codes
    // (Dec 30, 2026), and the operator's by 250 with the look at a printed code and the block on it.
    expect(size('organization')).toBeLessThan(88_000);
    expect(size('operator')).toBeLessThan(35_000);
    expect(boxes.organization.tools.size).toBeLessThanOrEqual(40);
    // Claude Code cuts a server's instructions off after 2 KB.
    expect(instructions('organization', 'https://voice.example.com').length).toBeLessThan(2_048);
    expect(instructions('operator', 'https://voice.example.com').length).toBeLessThan(2_048);
  });

  it('leave out what the API has not built', () => {
    const built = new Set(['getMe', 'getOrg']);
    const some = createToolbox('organization', {
      ...all,
      implemented: new Set(
        operations.filter((one) => built.has(one.id)).map((one) => routeKey(one.method, one.path)),
      ) as typeof api.implemented,
    });
    expect([...some.tools.keys()]).toEqual(['get_overview']);
  });
});
