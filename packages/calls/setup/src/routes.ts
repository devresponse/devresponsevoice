// The webhooks of design 10.1, served with the API kit's own route objects (briefs QUESTIONS.md Q18).
// Each engine route runs the one engine handler, with the adapter the route names.

import { createRouter, elevenLabsHook, openAiHook, ultravoxHook } from '@devresponse/voice-api-kit';
import { handleEngineHook } from './engine.ts';
import { ENGINE_ROUTES } from './webhook.ts';

export const routes = createRouter();

routes.openapi(openAiHook, async (c) => handleEngineHook(c, ENGINE_ROUTES.openai, c.req.valid('param').routeToken));
routes.openapi(ultravoxHook, async (c) => handleEngineHook(c, ENGINE_ROUTES.ultravox, c.req.valid('param').routeToken));
routes.openapi(elevenLabsHook, async (c) =>
  handleEngineHook(c, ENGINE_ROUTES.elevenlabs, c.req.valid('param').routeToken),
);
