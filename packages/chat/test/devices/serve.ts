// A website with the widget, and the chat behind it: this package's own routes, pages and policies over
// the test database, with the fakes for knowledge and the model.

import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createTestDatabase } from '@devresponse/voice-db/testing';
import { getRequestListener } from '@hono/node-server';
import { widgetFiles } from '../../src/assets.ts';
import { harness, ORG_A } from '../helpers.ts';

/** What the model answers to a question that has the word. */
const ANSWERS: Record<string, string> = {
  parking:
    'Yes, free parking is behind the building. Directions: https://maple.example/visit/getting-here/by-car/parking-behind-the-building-on-elm-street?from=chat\n\n- **Cars:** two hours\n- **Accessible spaces:** two, by the side door',
  whitening: 'Teeth whitening is $299.00 and takes about 60 minutes. '.repeat(12),
  word: 'Pneumonoultramicroscopicsilicovolcanoconiosispneumonoultramicroscopicsilicovolcanoconiosis',
};

export interface Site {
  /** The website's address; `/fr` is in French, `/left` has the button on the left. */
  url: string;
  close(): Promise<void>;
}

export async function serve(): Promise<Site> {
  const files = widgetFiles(undefined);
  if (files === null) throw new Error('the widget is not built: bun run build in packages/chat-widget');
  const database = await createTestDatabase();
  await database.seedOrg(ORG_A, { name: 'Maple Dental' });
  const h = harness(database, { files });
  h.model.respondWith(({ turns }) => {
    const question = turns.at(-1)?.text.toLowerCase() ?? '';
    return Object.entries(ANSWERS).find(([word]) => question.includes(word))?.[1] ?? 'Please ask the team.';
  });

  // Each request from an address of its own, so that the limits per address don't stop the visits.
  let address = 0;
  const chat = createServer(
    getRequestListener((request) => {
      const headers = new Headers(request.headers);
      address += 1;
      headers.set('x-real-ip', `address-${address}`);
      return h.handle(new Request(request, { headers }));
    }),
  );
  const site = createServer((request, response) => {
    response.setHeader('content-type', 'text/html; charset=utf-8');
    response.setHeader(
      'content-security-policy',
      `script-src ${at(chat)}; connect-src ${at(chat)}; frame-src ${at(chat)}`,
    );
    response.end(page(request.url ?? '/', `${at(chat)}/chat/v1/loader.js`, key));
  });
  await Promise.all([listen(chat), listen(site)]);
  const { key } = await h.widget(ORG_A, {
    websites: [at(site)],
    color: '#0b6e4f',
    answer_level: 'ai',
    texts: [
      {
        language: 'en',
        title: 'Ask Maple Dental',
        suggestions: ['Is there parking?', 'What does teeth whitening cost?', 'Do you take new patients this winter?'],
      },
      // As long as a title may be.
      { language: 'fr', title: 'Posez vos questions à la clinique dentaire de la rue des Érables'.slice(0, 60) },
    ],
  });
  return {
    url: at(site),
    async close() {
      for (const server of [chat, site]) {
        server.closeAllConnections();
        await new Promise((done) => server.close(done));
      }
      await database.dispose();
    },
  };
}

const at = (server: Server): string => `http://localhost:${(server.address() as AddressInfo).port}`;
const listen = (server: Server): Promise<void> => new Promise((done) => server.listen(0, () => done()));

/** A page as long as a real one, whose own styles are rude to every button and frame. */
function page(path: string, loader: string, key: string): string {
  const language = path === '/fr' ? 'fr' : 'en';
  const words = 'Maple Dental has looked after families in the neighbourhood since 1998. New patients are welcome. ';
  return `<!doctype html>
<html lang="${language}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Maple Dental</title>
</head>
<body>
<h1>Family dentistry on Elm Street</h1>
${`<p>${words.repeat(5)}</p>\n`.repeat(100)}
<script async src="${loader}" data-widget="${key}"${path === '/left' ? ' data-side="left"' : ''}></script>
</body>
</html>`;
}
