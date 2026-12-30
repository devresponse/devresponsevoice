// The structured logger: one JSON object per line on stdout, which the host collects (design 13.4).
// Every line carries the time, the level, the message, the bindings of its logger (role, package,
// org_id, call_id…) and, inside a span, the trace and span IDs, so logs join traces.
//
// Secrets and personal data. Values under a key that names a secret (`password`, `token`, `secret`,
// `authorization`, `api_key`, `cookie`…) are written as `[redacted]`, at any depth. Contracts'
// `Secret` prints as `[secret]` by itself. Log IDs, never a caller's number, name or words: a log line
// outlives the retention rules the database follows (12). A vendor's error text may quote any of them, so
// log it as `error_message: errorReason(error)`. Never under `message`: Railway keeps the line's own text
// (`msg`) there, and the field is lost.

import { trace } from '@opentelemetry/api';
import { z } from 'zod';

export const LOG_LEVELS = ['debug', 'info', 'warn', 'error'] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];
export const LogLevelSchema = z.enum(LOG_LEVELS);

export type LogFields = Record<string, unknown>;

export interface Logger {
  debug(message: string, fields?: LogFields): void;
  info(message: string, fields?: LogFields): void;
  warn(message: string, fields?: LogFields): void;
  error(message: string, fields?: LogFields): void;
  /** A logger whose lines also carry these fields. */
  child(bindings: LogFields): Logger;
}

export interface LoggerOptions {
  /** The lowest level written. Default `info`. */
  level?: LogLevel;
  bindings?: LogFields;
  /** Where each line goes. Default: stdout. Tests pass a function that collects lines. */
  write?: (line: string) => void;
  /** Default `() => new Date()`. */
  now?: () => Date;
}

const SECRET_KEY =
  /pass(?:word|phrase)?|secret|token|authorization|api[_-]?key|cookie|private[_-]?key|credential_value/i;
const MAX_DEPTH = 8;

function serializeError(error: Error, depth: number): LogFields {
  const out: LogFields = { name: error.name, message: error.message };
  if (error.stack !== undefined) out.stack = error.stack;
  const code = (error as { code?: unknown }).code;
  if (typeof code === 'string' || typeof code === 'number') out.code = code;
  if (error.cause !== undefined) out.cause = clean(error.cause, depth + 1);
  return out;
}

/** A copy safe to log: secret keys redacted, errors expanded, cycles and deep nesting cut. */
function clean(value: unknown, depth = 0, seen = new WeakSet<object>()): unknown {
  if (value === null || typeof value !== 'object') {
    return typeof value === 'bigint' ? value.toString() : value;
  }
  if (depth > MAX_DEPTH) return '[too deep]';
  if (seen.has(value)) return '[circular]';
  seen.add(value);
  if (value instanceof Error) return serializeError(value, depth);
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map((item) => clean(item, depth + 1, seen));
  // A class with its own toJSON (contracts' Secret) decides how it prints.
  if (typeof (value as { toJSON?: unknown }).toJSON === 'function') return value;
  const out: LogFields = {};
  for (const [key, item] of Object.entries(value)) {
    out[key] = SECRET_KEY.test(key) ? '[redacted]' : clean(item, depth + 1, seen);
  }
  return out;
}

const REASON_MAX = 500;
const NOT_FOR_LOGS: ReadonlyArray<readonly [RegExp, string]> = [
  // A URL's login and query string, which may carry a token.
  [/\/\/[^\s/@]+@/g, '//[redacted]@'],
  [/\?[^\s"']*=[^\s"']*/g, '?[redacted]'],
  [/\b(Bearer|Basic)\s+[^\s"',]+/gi, '$1 [redacted]'],
  // Vendors' keys (`sk-…`, `whsec_…`, Twilio's `SK…`), also half hidden by the vendor, and signed tokens.
  [/\b(?:sk|rk|whsec|xox[a-z])[-_][\w*.-]+/gi, '[key]'],
  [/\bSK[0-9a-f]{32}\b/gi, '[key]'],
  [/\beyJ[\w-]+(?:\.[\w-]*)*/g, '[key]'],
  [/[^\s@"'<>/[\]]+(?:@|%40)[^\s@"'<>/]+\.[a-z]{2,}/gi, '[email]'],
  // Phone numbers: international, also in a path (`%2B1604…`), then as people write them, then bare digits.
  [/(?:\+|%2B)\d(?:[\s().-]*\d){6,14}/gi, '[number]'],
  [/(?<![\w-])\(?\d{3}\)?[\s.-]?\d{3}[\s.-]\d{4}(?![\w-])/g, '[number]'],
  [/(?<![\w-])\d{10,15}(?![\w-])/g, '[number]'],
];

/**
 * Why something failed, for a log line: the error's message without keys, phone numbers and email
 * addresses, which vendors quote in theirs, and at most 500 characters.
 */
export function errorReason(error: unknown): string {
  let reason = error instanceof Error ? error.message : String(error);
  for (const [pattern, instead] of NOT_FOR_LOGS) reason = reason.replace(pattern, instead);
  return reason.length > REASON_MAX ? `${reason.slice(0, REASON_MAX)}…` : reason;
}

function traceFields(): LogFields {
  const context = trace.getActiveSpan()?.spanContext();
  if (context === undefined || !trace.isSpanContextValid(context)) return {};
  return { trace_id: context.traceId, span_id: context.spanId };
}

export function createLogger(options: LoggerOptions = {}): Logger {
  const minimum = LOG_LEVELS.indexOf(options.level ?? 'info');
  const write = options.write ?? ((line: string) => process.stdout.write(`${line}\n`));
  const now = options.now ?? (() => new Date());
  const bindings = (clean(options.bindings ?? {}) ?? {}) as LogFields;

  const log = (level: LogLevel, message: string, fields?: LogFields): void => {
    if (LOG_LEVELS.indexOf(level) < minimum) return;
    const line = {
      time: now().toISOString(),
      level,
      msg: message,
      ...bindings,
      ...traceFields(),
      ...((fields === undefined ? {} : clean(fields)) as LogFields),
    };
    let text: string;
    try {
      text = JSON.stringify(line);
    } catch {
      text = JSON.stringify({ time: line.time, level, msg: message, log_error: 'fields could not be serialized' });
    }
    write(text);
  };

  return {
    debug: (message, fields) => log('debug', message, fields),
    info: (message, fields) => log('info', message, fields),
    warn: (message, fields) => log('warn', message, fields),
    error: (message, fields) => log('error', message, fields),
    child: (more) => createLogger({ ...options, bindings: { ...options.bindings, ...more } }),
  };
}
