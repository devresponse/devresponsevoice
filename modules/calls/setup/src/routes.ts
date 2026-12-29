// The webhooks of design 10.1, served with the API kit's own route objects (briefs QUESTIONS.md Q18).
// Each engine route runs the one engine handler, and each carrier route the one carrier handler, with
// the adapter the route names.

import {
  createRouter,
  elevenLabsHook,
  openAiHook,
  telnyxHook,
  twilioHook,
  ultravoxHook,
} from '@devresponse/voice-api-kit';
import { handleCarrierHook } from './carrier.ts';
import { handleEngineHook } from './engine.ts';
import { CARRIER_ROUTES, ENGINE_ROUTES } from './webhook.ts';

export const routes = createRouter();

routes.openapi(openAiHook, async (c) => handleEngineHook(c, ENGINE_ROUTES.openai, c.req.valid('param').routeToken));
routes.openapi(ultravoxHook, async (c) => handleEngineHook(c, ENGINE_ROUTES.ultravox, c.req.valid('param').routeToken));
routes.openapi(elevenLabsHook, async (c) =>
  handleEngineHook(c, ENGINE_ROUTES.elevenlabs, c.req.valid('param').routeToken),
);
routes.openapi(twilioHook, async (c) => handleCarrierHook(c, CARRIER_ROUTES.twilio, c.req.valid('param').routeToken));
routes.openapi(telnyxHook, async (c) => handleCarrierHook(c, CARRIER_ROUTES.telnyx, c.req.valid('param').routeToken));
