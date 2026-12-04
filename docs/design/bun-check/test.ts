import { Hono } from 'hono';
import { Kysely, PostgresDialect, sql } from 'kysely';
import pg from 'pg';
import { z } from 'zod';
import OpenAI from 'openai';
import { SidebandWS } from 'openai/resources/live/sideband/ws';
import twilio from 'twilio';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import Anthropic from '@anthropic-ai/sdk';
import { ElevenLabsClient } from '@elevenlabs/elevenlabs-js';
import { S3Client, PutObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import * as postmark from 'postmark';
import { createCipheriv, createDecipheriv, randomBytes, createHmac } from 'node:crypto';

const R: [string, boolean, string?][] = [];
const ok = (n: string, v: boolean, d = '') => { R.push([n, v, d]); };
const PG = { host: '/var/tmp', port: 5433, user: 'postgres', database: 'postgres' };
const rt = typeof Bun !== 'undefined' ? `bun ${Bun.version}` : `node ${process.version}`;

// 1 crypto envelope
try {
  const master = randomBytes(32), dek = randomBytes(32);
  const enc = (k: Buffer, p: Buffer) => { const iv = randomBytes(12); const c = createCipheriv('aes-256-gcm', k, iv); const ct = Buffer.concat([c.update(p), c.final()]); return { iv, ct, tag: c.getAuthTag() }; };
  const dec = (k: Buffer, e: any) => { const d = createDecipheriv('aes-256-gcm', k, e.iv); d.setAuthTag(e.tag); return Buffer.concat([d.update(e.ct), d.final()]); };
  const wrapped = enc(master, dek), secret = enc(dek, Buffer.from('sk-test-123'));
  ok('AES-256-GCM envelope (node:crypto)', dec(dec(master, wrapped), secret).toString() === 'sk-test-123');
} catch (e: any) { ok('AES-256-GCM envelope', false, e.message); }

// 2 Postgres: kysely, SKIP LOCKED, LISTEN/NOTIFY
try {
  const pool = new pg.Pool(PG);
  const db = new Kysely<any>({ dialect: new PostgresDialect({ pool }) });
  await sql`drop table if exists jobs; create table jobs(id serial primary key, kind text, taken bool default false)`.execute(db).catch(async () => {
    await sql`drop table if exists jobs`.execute(db); await sql`create table jobs(id serial primary key, kind text, taken bool default false)`.execute(db);
  });
  await db.insertInto('jobs').values([{ kind: 'a' }, { kind: 'b' }]).execute();
  const t1 = await pool.connect(), t2 = await pool.connect();
  await t1.query('begin'); await t2.query('begin');
  const a = await t1.query('select id from jobs order by id for update skip locked limit 1');
  const b = await t2.query('select id from jobs order by id for update skip locked limit 1');
  await t1.query('commit'); await t2.query('commit'); t1.release(); t2.release();
  ok('Kysely + pg, SKIP LOCKED job claim', a.rows[0].id !== b.rows[0].id, `${a.rows[0].id} vs ${b.rows[0].id}`);
  const l = new pg.Client(PG); await l.connect(); await l.query('listen credentials_changed');
  const got = new Promise<string>(r => l.on('notification', m => r(m.payload!)));
  await pool.query(`select pg_notify('credentials_changed','biz_42')`);
  ok('pg LISTEN/NOTIFY', (await Promise.race([got, new Promise<string>(r => setTimeout(() => r('timeout'), 2000))])) === 'biz_42');
  await l.end(); await db.destroy();
} catch (e: any) { ok('Postgres', false, e.message); }

// 3 Bun.sql LISTEN (built-in driver)
if (typeof Bun !== 'undefined') {
  try {
    const s = new Bun.SQL({ url: 'postgres://postgres@localhost:5433/postgres', path: '/var/tmp/.s.PGSQL.5433' } as any);
    const r = await s`select 1 as x`;
    ok('Bun.sql basic query', r[0].x === 1);
    ok('Bun.sql has listen()', typeof (s as any).listen === 'function');
    await s.close();
  } catch (e: any) { ok('Bun.sql', false, e.message); }
}

// 4 HTTP: Hono webhooks + Twilio/OpenAI signature checks + MCP server, all on one port; plus fake sideband WS
const twToken = 'tw_secret', oaSecret = 'whsec_' + Buffer.from('oa-secret-bytes-123456').toString('base64');
async function mcpHandle(req: Request) {
  const mcp = new McpServer({ name: 'drv-tools', version: '0.0.1' });
  mcp.tool('lookup_contact', { phone: z.string() }, async ({ phone }) => ({ content: [{ type: 'text', text: `contact for ${phone}` }] }));
  const t = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  await mcp.connect(t); return t.handleRequest(req);
}
const app = new Hono();
app.post('/hooks/twilio', async c => {
  const body = Object.fromEntries(new URLSearchParams(await c.req.text()));
  return c.json({ valid: twilio.validateRequest(twToken, c.req.header('x-twilio-signature')!, c.req.url, body) });
});
app.post('/hooks/openai', async c => {
  const oa = new OpenAI({ apiKey: 'x', webhookSecret: oaSecret });
  try { const ev = await oa.webhooks.unwrap(await c.req.text(), c.req.raw.headers); return c.json({ valid: true, type: (ev as any).type }); }
  catch (e: any) { return c.json({ valid: false, err: e.message }); }
});
app.all('/mcp', c => mcpHandle(c.req.raw));

let port = 0; let stop: () => void;
const sidebandMsgs: string[] = [];
if (typeof Bun !== 'undefined') {
  const srv = Bun.serve({
    port: 0,
    fetch(req, server) {
      if (new URL(req.url).pathname.includes('sideband') || req.headers.get('upgrade') === 'websocket') {
        if (server.upgrade(req, { data: { auth: req.headers.get('authorization') } })) return;
      }
      return app.fetch(req);
    },
    websocket: {
      open(ws: any) { ws.send(JSON.stringify({ type: 'session.created', auth_seen: !!ws.data.auth })); },
      message(ws, m) { sidebandMsgs.push(String(m)); ws.send(JSON.stringify({ type: 'conversation.item.done', echo: String(m).slice(0, 30) })); },
    },
  });
  port = srv.port!; stop = () => srv.stop(true);
} else {
  const { serve } = await import('@hono/node-server').catch(() => ({ serve: null as any }));
  if (!serve) { ok('node http server', false, 'no @hono/node-server'); }
}
const base = `http://localhost:${port}`;

if (port) {
  // Twilio signature
  const params = { CallSid: 'CA123', From: '+15555550100' };
  const url = `${base}/hooks/twilio`;
  const sig = twilio.getExpectedTwilioSignature(twToken, url, params);
  const tw = await (await fetch(url, { method: 'POST', headers: { 'x-twilio-signature': sig, 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(params) })).json();
  ok('Hono webhook + Twilio signature check', tw.valid === true);
  // OpenAI standard-webhooks signature
  const id = 'wh_1', ts = Math.floor(Date.now() / 1000).toString();
  const payload = JSON.stringify({ id: 'evt_1', object: 'event', type: 'live.transport.incoming', created_at: +ts, data: { call_id: 'rtc_1' } });
  const key = Buffer.from(oaSecret.slice(6), 'base64');
  const s = 'v1,' + createHmac('sha256', key).update(`${id}.${ts}.${payload}`).digest('base64');
  const oa = await (await fetch(`${base}/hooks/openai`, { method: 'POST', headers: { 'webhook-id': id, 'webhook-timestamp': ts, 'webhook-signature': s }, body: payload })).json();
  ok('OpenAI webhook signature (SDK unwrap)', oa.valid === true, oa.err || oa.type);
  // MCP over streamable HTTP
  try {
    const cl = new Client({ name: 't', version: '1' });
    await cl.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`)));
    const tools = await cl.listTools();
    const r: any = await cl.callTool({ name: 'lookup_contact', arguments: { phone: '+1555' } });
    ok('MCP tool server (streamable HTTP, web-standard transport)', tools.tools.length === 1 && r.content[0].text.includes('+1555'));
    await cl.close();
  } catch (e: any) { ok('MCP tool server', false, e.message); }
  // OpenAI SDK sideband over WS (uses the ws package) against the fake server
  try {
    const client = new OpenAI({ apiKey: 'sk-test', baseURL: `${base}/v1` });
    const sb = new SidebandWS(client, { session_id: 'rtc_1' } as any);
    const first = await new Promise<any>((res, rej) => { sb.on('event' as any, (e: any) => res(e)); sb.on('error' as any, (e: any) => rej(e)); setTimeout(() => rej(new Error('timeout')), 3000); });
    ok('OpenAI SDK SidebandWS connects with auth header', first?.type === 'session.created' && first.auth_seen === true, (sb as any).url?.toString());
    sb.close?.({ code: 1000, reason: 'bye' } as any);
  } catch (e: any) { ok('OpenAI SDK SidebandWS', false, e.message); }
  // native WebSocket client with headers (Bun extension)
  try {
    const ws = new WebSocket(`ws://localhost:${port}/v1/sideband`, { headers: { Authorization: 'Bearer x' } } as any);
    const m = await new Promise<any>((res, rej) => { ws.onmessage = e => res(JSON.parse(String(e.data))); ws.onerror = rej; setTimeout(() => rej(new Error('timeout')), 3000); });
    ok('Native WebSocket client with auth header', m.auth_seen === true); ws.close();
  } catch (e: any) { ok('Native WebSocket client', false, e.message); }
}

// 5 other SDKs construct + offline work
try { new Anthropic({ apiKey: 'x' }); new ElevenLabsClient({ apiKey: 'x' }); new postmark.ServerClient('x'); ok('Anthropic, ElevenLabs, Postmark SDKs load', true); } catch (e: any) { ok('Other SDKs', false, e.message); }
try {
  const s3 = new S3Client({ region: 'ca-central-1', credentials: { accessKeyId: 'a', secretAccessKey: 'b' } });
  const u = await getSignedUrl(s3, new PutObjectCommand({ Bucket: 'b', Key: 'rec.wav' }), { expiresIn: 60 });
  ok('AWS S3 presign', u.includes('X-Amz-Signature'));
} catch (e: any) { ok('AWS S3', false, e.message); }
try { const j = z.toJSONSchema(z.object({ to: z.string(), purpose: z.enum(['callback', 'reminder']) })); ok('Zod 4 JSON schema', (j as any).type === 'object'); } catch (e: any) { ok('Zod', false, e.message); }

stop?.();
console.log(`RUNTIME ${rt}`);
for (const [n, v, d] of R) console.log(`${v ? 'PASS' : 'FAIL'}  ${n}${d ? '  (' + d + ')' : ''}`);
process.exit(0);
