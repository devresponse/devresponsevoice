// @devresponse/voice-calls-messages (W1-APPT; design 7.5, 10.3 to 10.5): messages and caller
// verification, in the calls module's schema. apps/server wires `createMessageService` as `messages`
// and `createVerificationService` as `verification` (AGENTS.md "Services"); README.md shows the wiring.

export {
  HANDOFF_EVENTS as CHAT_HANDOFF_EVENTS,
  type HandoffEventRow as ChatHandoffEventRow,
  handoffEvent as chatHandoffEvent,
} from './chat-handoffs.ts';
export * from './code-cap.ts';
export * from './code-messages.ts';
export * from './deps.ts';
export * from './factories.ts';
export * from './message-api.ts';
export * from './messages.ts';
export * from './rows.ts';
export * from './verification.ts';
