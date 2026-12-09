// A logger for tests that keeps each line with its fields as given, unserialized, so a test can read
// the very value the dispatcher caught (the suite's `log` feature) and check what a line leaves out.

import type { Logger } from '@devresponse/voice-core';

export interface LoggedLine {
  level: 'debug' | 'info' | 'warn' | 'error';
  message: string;
  fields: Record<string, unknown>;
}

export function recordingLogger(): { logger: Logger; lines: LoggedLine[] } {
  const lines: LoggedLine[] = [];
  const make = (bindings: Record<string, unknown>): Logger => {
    const write =
      (level: LoggedLine['level']) =>
      (message: string, fields: Record<string, unknown> = {}) => {
        lines.push({ level, message, fields: { ...bindings, ...fields } });
      };
    return {
      debug: write('debug'),
      info: write('info'),
      warn: write('warn'),
      error: write('error'),
      child: (more) => make({ ...bindings, ...more }),
    };
  };
  return { logger: make({}), lines };
}

/** The values the dispatcher caught and logged as failures answered `unavailable`, oldest first. */
export function loggedFailures(lines: readonly LoggedLine[]): unknown[] {
  return lines.filter((line) => line.level === 'error').map((line) => line.fields.error);
}
