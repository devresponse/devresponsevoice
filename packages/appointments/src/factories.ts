// The factories the composition root wires into `Services` (AGENTS.md "Services"; packages/api-kit
// README, "Reaching the database and other services"): `appointments`, the contracts'
// AppointmentService, `messages`, its MessageService, and `verification`, its CallerVerification. The tool server (W1-TOOLS) and the dialer
// (W2-DIAL) read them as `domain(services, 'appointments')` and `domain(services, 'messages')`.

import { env as apiKitEnv, type Services } from '@devresponse/voice-api-kit';
import { PostgresAppointmentService } from './appointments.ts';
import { depsFromServices } from './deps.ts';
import { type CallbackFailureReport, PostgresMessageService } from './messages.ts';
import { PostgresCallerVerification, type VerificationOptions } from './verification.ts';

/**
 * The `appointments` service. It holds no state of its own, so one per process is enough; every
 * method runs in the transaction its caller passes, and reads the other services from `services`
 * when it runs (deps.ts), so it may be built before they are wired.
 */
export function createAppointmentService(services: Services): PostgresAppointmentService {
  return new PostgresAppointmentService({ deps: depsFromServices(services) });
}

/**
 * The `messages` service, stateless like `appointments`. Its callbacks are made through
 * `domain(services, 'tasks')` (W2-TASK). `onCallbackFailure` is the hook for an error tracker; every
 * failure is logged as an error line whether or not it is given (QUESTIONS.md Q11).
 */
export function createMessageService(
  services: Services,
  options: { onCallbackFailure?: (error: unknown, report: CallbackFailureReport) => void } = {},
): PostgresMessageService {
  return new PostgresMessageService({
    deps: depsFromServices(services),
    ...(options.onCallbackFailure === undefined ? {} : { onCallbackFailure: options.onCallbackFailure }),
  });
}

/**
 * The `verification` service (CallerVerification), stateless like the others. `numberGuard` is
 * required: the contracts' `referenceNumberGuard` until W2-RULES's guard replaces it (QUESTIONS.md
 * Q16). It texts codes through `services.adapters` with the credential
 * `domain(services, 'credentials').byId` reads, and asks `consent` and `limits` first. Each code
 * text's status URL starts with `publicOrigin`, or the API kit's `VOICE_PUBLIC_ORIGIN` when not given.
 */
export function createVerificationService(
  services: Services,
  options: Omit<VerificationOptions, 'deps'>,
): PostgresCallerVerification {
  return new PostgresCallerVerification({
    deps: depsFromServices(services),
    ...options,
    publicOrigin: options.publicOrigin ?? apiKitEnv.read().VOICE_PUBLIC_ORIGIN,
  });
}
