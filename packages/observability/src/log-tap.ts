// The log tap (docs/briefs QUESTIONS.md Q37): a `write` for packages/core's logger that passes every
// line through unchanged and counts the warning and error lines by message, in `voice.log.lines`,
// which reaches the metric store like the SLO metrics. Operator alerts are error lines with fixed
// messages (W1-SAFE's ALERTS, W1-FAIL's alerts, W1-KNOW's `knowledge.deletion_overdue`), so the rules
// watch them by message. Nothing of a line is kept but its level and message: the lines themselves
// stay in the host's logs.

import { METER_NAME } from '@devresponse/voice-core';
import { type Counter, type MeterProvider, metrics } from '@opentelemetry/api';
import { WATCHED_LOG_MESSAGES } from './log-lines.ts';
import { COUNTED_LOG_LEVELS, OBSERVABILITY_METRICS } from './metrics.ts';

export const LOG_TAP = {
  /** Distinct messages counted per process; the rest count as `other`, but a watched message never does. */
  MAX_MESSAGES: 200,
  /** A message longer than this is cut, so a stray long message can't bloat the store. */
  MAX_MESSAGE_CHARS: 120,
  /** What a message past MAX_MESSAGES, or a line that isn't a logger's JSON, counts as. */
  OTHER: 'other',
} as const;

export interface LogTap {
  /** The logger's `write` option: counts the line, then passes it on unchanged. */
  readonly write: (line: string) => void;
}

const COUNTED: ReadonlySet<string> = new Set(COUNTED_LOG_LEVELS);

/**
 * A tap in front of `next` (default: stdout, as core's logger writes). Each process makes one and
 * gives its `write` to every logger it creates. Counting never throws and never changes the line.
 */
export function createLogTap(
  next: (line: string) => void = (line) => process.stdout.write(`${line}\n`),
  options: { maxMessages?: number } = {},
): LogTap {
  const maxMessages = options.maxMessages ?? LOG_TAP.MAX_MESSAGES;
  const seen = new Set<string>();
  // The SDK may be registered after the tap is made, so the counter is made per provider, as core's
  // metrics.ts does.
  let counter: { provider: MeterProvider; instrument: Counter } | null = null;
  const count = (level: string, message: string) => {
    const provider = metrics.getMeterProvider();
    if (counter === null || counter.provider !== provider) {
      const spec = OBSERVABILITY_METRICS.LOG_LINES;
      counter = {
        provider,
        instrument: provider
          .getMeter(METER_NAME)
          .createCounter(spec.name, { unit: spec.unit, description: spec.description }),
      };
    }
    let key = message.slice(0, LOG_TAP.MAX_MESSAGE_CHARS);
    // A message a rule or the digest watches is always counted as itself, and takes no place under the cap.
    if (!seen.has(key) && !WATCHED_LOG_MESSAGES.has(key)) {
      if (seen.size >= maxMessages) key = LOG_TAP.OTHER;
      else seen.add(key);
    }
    counter.instrument.add(1, { level, message: key });
  };
  return {
    write: (line) => {
      try {
        const level = levelOf(line);
        if (level !== null && COUNTED.has(level.level)) count(level.level, level.message);
      } catch {
        // Counting is best effort: the line still goes out.
      }
      next(line);
    },
  };
}

/** A line's level and message, or null for a line that isn't one object with both as strings. */
function levelOf(line: string): { level: string; message: string } | null {
  // Every core logger line starts with {"time":…,"level":…,"msg":…; a cheap check skips the rest.
  if (!line.startsWith('{') || !(line.includes('"level":"warn"') || line.includes('"level":"error"'))) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) return null;
  const { level, msg } = parsed as { level?: unknown; msg?: unknown };
  if (typeof level !== 'string') return null;
  return { level, message: typeof msg === 'string' && msg.length > 0 ? msg : LOG_TAP.OTHER };
}
