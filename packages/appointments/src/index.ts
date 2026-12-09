// @devresponse/voice-appointments (W1-APPT; design 2.1, 7.5, 10.3 to 10.5): appointments, messages
// and caller verification. apps/server wires `createAppointmentService` as `appointments` and
// `createMessageService` as `messages` (AGENTS.md "Services"); README.md shows the wiring.

export * from './appointments.ts';
export * from './availability.ts';
export * from './deps.ts';
export * from './factories.ts';
export * from './messages.ts';
export * from './slots.ts';
export type * from './tables.ts';
export * from './time.ts';
