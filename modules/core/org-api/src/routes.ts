// W1-API's routes (design 10.4), each implemented with the catalog's own route object, so its schema
// and scope stay as declared (packages/api-kit README, "Implementing a route"). `/v1/me` is answered
// by the API kit itself (QUESTIONS.md Q1).

import { createRouter } from '@devresponse/voice-api-kit';
import { registerAgentRoutes } from './agent-routes.ts';
import { registerCallRoutes } from './call-routes.ts';
import { registerContactRoutes } from './contact-routes.ts';
import { registerDashboardRoutes } from './dashboard-routes.ts';
import { registerEnrolmentRoutes } from './enrolment-routes.ts';
import { registerNumberRoutes } from './number-routes.ts';
import { registerOpsOrgRoutes } from './ops-org-routes.ts';
import { registerOpsRoutes } from './ops-routes.ts';
import { registerOrgRoutes } from './org-routes.ts';
import { registerProductHoldRoutes } from './product-hold-routes.ts';

export const routes = createRouter();
registerContactRoutes(routes);
registerOrgRoutes(routes);
registerEnrolmentRoutes(routes);
registerProductHoldRoutes(routes);
registerOpsOrgRoutes(routes);
registerAgentRoutes(routes);
registerNumberRoutes(routes);
registerCallRoutes(routes);
registerDashboardRoutes(routes);
registerOpsRoutes(routes);
