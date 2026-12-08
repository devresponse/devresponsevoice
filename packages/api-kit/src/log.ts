// What the API writes to the log. F2 builds the shared logger in @devresponse/voice-core; until it
// merges, the API takes this small interface and logs JSON lines by default, so the swap is one
// function (brief F4, "Notes").

export interface ApiLogger {
  info(msg: string, fields?: Record<string, unknown>): void;
  warn(msg: string, fields?: Record<string, unknown>): void;
  error(msg: string, fields?: Record<string, unknown>): void;
}

function line(level: string, msg: string, fields: Record<string, unknown> | undefined): string {
  return JSON.stringify({ level, msg, ...fields });
}

/** One JSON object per line on stdout and stderr. */
export const consoleLogger: ApiLogger = {
  info: (msg, fields) => console.log(line('info', msg, fields)),
  warn: (msg, fields) => console.warn(line('warn', msg, fields)),
  error: (msg, fields) => console.error(line('error', msg, fields)),
};

/** Drops everything; for tests that check behaviour, not the log. */
export const silentLogger: ApiLogger = { info: () => {}, warn: () => {}, error: () => {} };

/** Keeps every entry in memory; for tests that check what was logged. */
export class MemoryLogger implements ApiLogger {
  readonly entries: { level: 'info' | 'warn' | 'error'; msg: string; fields: Record<string, unknown> }[] = [];
  info(msg: string, fields: Record<string, unknown> = {}): void {
    this.entries.push({ level: 'info', msg, fields });
  }
  warn(msg: string, fields: Record<string, unknown> = {}): void {
    this.entries.push({ level: 'warn', msg, fields });
  }
  error(msg: string, fields: Record<string, unknown> = {}): void {
    this.entries.push({ level: 'error', msg, fields });
  }
}
