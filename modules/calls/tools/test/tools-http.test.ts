// Each of the 14 tools through POST /tools/{name} (tool-suite.ts).

import { useTestDatabase } from '@devresponse/voice-db/testing';
import { viaHttp } from './harness.ts';
import { toolSuite } from './tool-suite.ts';

const database = useTestDatabase();

toolSuite(database, [['/tools/{name}', viaHttp]]);
