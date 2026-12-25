import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { afterAll, beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import { checkScript, framePolicy, widgetFiles } from '../src/assets.ts';
import { clearChats, type Harness, harness, ORG_A } from './helpers.ts';

const database = useTestDatabase();
const dir = mkdtempSync(join(tmpdir(), 'chat-assets-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const names = { loader: 'loader.js', script: 'panel.0a1b.js', style: 'panel.2c3d.css' };
for (const name of Object.values(names)) writeFileSync(join(dir, name), `/* ${name} */`);
writeFileSync(join(dir, 'manifest.json'), JSON.stringify(names));

let h: Harness;
beforeEach(async () => {
  await clearChats(database);
  h = harness(database, { files: widgetFiles(dir) });
});

describe("the widget's files", () => {
  it('sends the loader and the assets compressed, the assets for good', async () => {
    const loader = await h.request('GET', '/chat/v1/loader.js', { headers: { 'accept-encoding': 'gzip' } });
    expect(loader.headers.get('content-encoding')).toBe('gzip');
    expect(gunzipSync(await loader.arrayBuffer()).toString()).toBe('/* loader.js */');
    expect(loader.headers.get('cache-control')).toBe('public, max-age=3600');
    const style = await h.request('GET', `/chat/v1/assets/${names.style}`);
    expect(style.headers.get('content-type')).toBe('text/css; charset=utf-8');
    expect(style.headers.get('cache-control')).toContain('immutable');
    expect(await style.text()).toBe(`/* ${names.style} */`);
    expect((await h.request('GET', '/chat/v1/assets/panel.ffff.js')).status).toBe(404);
    expect((await h.request('GET', '/chat/v1/assets/..%2Fmanifest.json')).status).toBe(422);
  });

  it("lets only the widget's websites frame the panel, and no text of the widget become markup", async () => {
    const widget = await h.widget(ORG_A, {
      websites: ['https://www.example.com', 'https://*.example.org'],
      texts: [{ language: 'en', title: '</script><script>alert(1)</script>' }],
    });
    const res = await h.request('GET', `/chat/v1/frame/${widget.key}`);
    const policy = res.headers.get('content-security-policy') ?? '';
    expect(policy).toContain('frame-ancestors https://www.example.com https://*.example.org;');
    expect(policy).not.toContain('unsafe');
    const html = await res.text();
    expect(html).toContain(`src="../assets/${names.script}"`);
    expect(html.match(/<\/script>/g)).toHaveLength(2);
    const data = JSON.parse(/id="data">(.*?)<\/script>/.exec(html)?.[1] ?? '');
    expect(data.widget.texts[0].title).toBe('</script><script>alert(1)</script>');
    expect(framePolicy([], null)).toContain("frame-ancestors 'none'");
    expect(checkScript(null)).toBe('');
    expect(checkScript({ script: 'https://check.example/api.js?x=1&y="><script>' })).toBe(
      '\n<script async id="check" src="https://check.example/api.js?x=1&amp;y=%22%3E%3Cscript%3E"></script>',
    );
    expect(framePolicy([], { script: 'https://check.example/api.js?x=1' })).toContain(
      'frame-src https://check.example;',
    );
    expect((await h.request('GET', '/chat/v1/frame/wk_none')).status).toBe(404);
  });

  it('answers 503 when the widget is not built', async () => {
    h = harness(database);
    expect((await h.request('GET', '/chat/v1/loader.js')).status).toBe(503);
    expect(widgetFiles(join(dir, 'none'))).toBeNull();
  });
});
