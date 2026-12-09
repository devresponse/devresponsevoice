// Each of the 14 tools through POST /mcp (tool-suite.ts), as a 2025-era MCP client calls them.

import { useTestDatabase } from '@devresponse/voice-db/testing';
import { viaMcp } from './harness.ts';
import { toolSuite } from './tool-suite.ts';

const database = useTestDatabase();

toolSuite(database, [['/mcp', viaMcp]]);
