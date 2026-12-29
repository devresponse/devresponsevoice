// The factories the composition root wires into `Services` (AGENTS.md "Services"; packages/api-kit
// README, "Reaching the database and other services"): `messages`, the contracts' MessageService, and
// `verification`, its CallerVerification. The tool server (W1-TOOLS), the dialer (W2-DIAL), the safety
// net (W1-SAFE) and the chat (W2-CHAT) read them as `domain(services, 'messages')` and
// `domain(services, 'verification')`.

import { env as apiKitEnv, type Services } from '@devresponse/voice-api-kit';
import { depsFromServices } from './deps.ts';
import { type CallbackFailureReport, PostgresMessageService } from './messages.ts';
import { PostgresCallerVerification, type VerificationOptions } from './verification.ts';

/**
 * The `messages` service. It holds no state of its own, so one per process is enough. Its callbacks
 * are made through `domain(services, 'tasks')` (W2-TASK). `onCallbackFailure` is the hook for an
 * error tracker; every failure is logged as an error line whether or not it is given (QUESTIONS.md Q11).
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
 * The `verification` service (CallerVerification), stateless like `messages`. `numberGuard` is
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
