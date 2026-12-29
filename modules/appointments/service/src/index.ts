// @devresponse/voice-appointments (W1-APPT; design 2.1, 7.5, 10.3 to 10.5): appointments, services,
// staff and availability, in the appointments schema. apps/server wires `createAppointmentService`
// as `appointments` (AGENTS.md "Services"); README.md shows the wiring. Messages and caller
// verification are the calls module's (@devresponse/voice-calls-messages).

export * from './appointments.ts';
export * from './availability.ts';
export * from './deps.ts';
export * from './factories.ts';
export * from './services.ts';
export * from './slots.ts';
export * from './time.ts';
