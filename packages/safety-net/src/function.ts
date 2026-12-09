// The safety net's Twilio Function (`function/safety-net.js`): its source, uploaded as is, and the hash
// the deployment keeps with each account, so it deploys again only when the code changes (briefs
// W1-SAFE "Where the safety net runs").

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

/** The Function's path in its service: the trunk's disaster recovery URL is `https://<domain>/safety-net`. */
export const FUNCTION_PATH = '/safety-net';

/** The Function's source, read once from the package. */
export const functionSource: string = readFileSync(new URL('../function/safety-net.js', import.meta.url), 'utf8');

/** SHA-256 of the source, in hex. */
export const functionHash: string = createHash('sha256').update(functionSource).digest('hex');

/** The Function's environment, which the deployment sets on its service (`context.*`). */
export interface FunctionEnvironment {
  SYNC_SERVICE_SID: string;
  SYNC_MAP_NAME: string;
  SYNC_LIST_NAME: string;
}

/** The Sync names each account's service uses. */
export const SYNC_NAMES = { map: 'numbers', list: 'events' } as const;
