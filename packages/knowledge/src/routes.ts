// W1-KNOW's routes (design 10.4 "Facts", "Knowledge", "Deletions"; "Search index" under /v1/ops),
// each implemented with the catalog's own route object (packages/api-kit README, "Implementing a route").

import { createRouter } from '@devresponse/voice-api-kit';
import { registerDeletionRoutes } from './deletion-routes.ts';
import { registerDocumentRoutes } from './document-routes.ts';
import { registerFactRoutes } from './fact-routes.ts';
import { registerSearchIndexRoutes } from './index-routes.ts';

export const routes = createRouter();
registerFactRoutes(routes);
registerDocumentRoutes(routes);
registerDeletionRoutes(routes);
registerSearchIndexRoutes(routes);
