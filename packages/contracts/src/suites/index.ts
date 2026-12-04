// One contract suite per interface. An adapter or a service passes its suite to be done (20.5, F3);
// each fake passes its own. Suites use @devresponse/voice-testing, so they run on Bun and Node 24.

export * from './events.ts';
export * from './instance.ts';
