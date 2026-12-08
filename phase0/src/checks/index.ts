// Every check, in the order the README runs them. A new check is added here and nowhere else.

import type { Check } from '../context.ts';
import { attestation } from './attestation.ts';
import { delegation } from './delegation.ts';
import { disasterRecovery } from './disaster-recovery.ts';
import { doctor } from './doctor.ts';
import { failoverCodes } from './failover-codes.ts';
import { opening } from './opening.ts';
import { outA } from './out-a.ts';
import { outB } from './out-b.ts';
import { reattach } from './reattach.ts';
import { soak } from './soak.ts';
import { storeFalse } from './store-false.ts';
import { twilioSetup, twilioTeardown } from './twilio-setup.ts';
import { twilioSignature } from './twilio-signature.ts';
import { webhookByApi } from './webhook-by-api.ts';

export const CHECKS: readonly Check[] = [
  doctor,
  twilioSetup,
  outA,
  outB,
  delegation,
  opening,
  reattach,
  storeFalse,
  disasterRecovery,
  failoverCodes,
  attestation,
  webhookByApi,
  twilioSignature,
  soak,
  twilioTeardown,
];
