// Design 19, row 15: "OpenAI: whether a webhook can be created by API in an organization's own project".
// How: read-only. OpenAI's webhooks guide describes the dashboard only, so the script asks three
// likely paths with GET and prints each status and error. It never sends a POST: creating a webhook
// endpoint in a real project is the operator's step, not a test's.

import type { Check, CheckContext } from '../context.ts';
import { errorText, message } from './live-common.ts';

const ROW = "OpenAI: whether a webhook can be created by API in an organization's own project";

export async function runWebhookByApi(ctx: CheckContext): Promise<void> {
  const { report } = ctx;
  const clean = (text: string) => ctx.redactor.text(text);
  // Guesses: none of these paths is documented.
  const paths = [
    '/webhooks',
    '/webhook_endpoints',
    `/organization/projects/${encodeURIComponent(ctx.env.OPENAI_PROJECT_ID)}/webhooks`,
  ];
  let found = 0;
  for (const path of paths) {
    const shown = clean(path);
    try {
      const got = await ctx.live.request('GET', path);
      if (got.ok) {
        found += 1;
        const keys =
          got.json !== null && typeof got.json === 'object' ? Object.keys(got.json).join(', ') : 'not a JSON object';
        report.measured(ROW, `GET ${shown} answered ${got.status} (keys: ${keys || 'none'})`);
      } else {
        report.measured(ROW, `GET ${shown} answered ${got.status}: ${clean(errorText(got))}`);
      }
    } catch (error) {
      report.measured(ROW, `GET ${shown} got no answer: ${clean(message(error))}`);
    }
  }
  report.note(
    ROW,
    "OpenAI's webhooks guide describes creating an endpoint in the dashboard only (Settings > Project > Webhooks) and documents no API for it. " +
      (found > 0
        ? `${found} of the guessed paths answered a GET, so an API may exist: read the answers in the recording. The script sent no POST`
        : 'None of the guessed paths answered a GET, so nothing here shows an API: plan for the owner creating it in the dashboard. A 401 or 403 above may mean the key lacks the scope, not that the path is missing'),
  );
}

export const webhookByApi: Check = {
  name: 'webhook-by-api',
  row: ROW,
  proves:
    'Whether OpenAI answers on any likely path for listing webhook endpoints by API (read-only; nothing is created)',
  operator: '',
  needs: ['OPENAI_API_KEY', 'OPENAI_PROJECT_ID'],
  places_call: false,
  run: (ctx) => runWebhookByApi(ctx),
};
