// The factories the composition root wires into `Services` (AGENTS.md "Services"; packages/api-kit
// README, "Reaching the database and other services"): `messages`, the contracts' MessageService, and
// `verification`, its CallerVerification. The tool server (W1-TOOLS), the dialer (W2-DIAL), the safety
// net (W1-SAFE) and the chat (W2-CHAT) read them as `domain(services, 'messages')` and
// `domain(services, 'verification')`.

import type { Services } from '@devresponse/voice-api-kit';
import { PostgresCodeMessageService } from './code-messages.ts';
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
 * Q16). It asks `consent` first, and texts codes through the sms module
 * (`domain(services, 'sms')`, contracts SmsService), which sends them through the carrier and account
 * that hold the number on the call.
 */
export function createVerificationService(
  services: Services,
  options: Omit<VerificationOptions, 'deps'>,
): PostgresCallerVerification {
  return new PostgresCallerVerification({ deps: depsFromServices(services), ...options });
}

/**
 * The `codeMessages` service (contracts Q280), stateless. It reads `sms`, `consent`, `credentials` and
 * `keys` from `services` when a message is sent.
 */
export function createCodeMessageService(
  services: Services,
  options: { publicOrigin?: string | null } = {},
): PostgresCodeMessageService {
  return new PostgresCodeMessageService(services, options);
}
