// @devresponse/voice-calls-setup (W1-SETUP): the webhooks of design 10.1. The server discovers
// `routes` (src/routes.ts); `usePublicOrigin` sets the edge's public origin for one Services.

export { type HoursNow, hoursAt } from './hours.ts';
export { routes } from './routes.ts';
export { usePublicOrigin } from './webhook.ts';
