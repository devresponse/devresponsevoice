// OpenTelemetry tracing with manual spans (design 5 "Telemetry": automatic instrumentation is weaker
// on Bun). Packages use only the OpenTelemetry API, through `withSpan`; with no SDK registered every
// span is a no-op that costs almost nothing. W1-OPS registers the SDK and the exporter at start
// (design 20.5 W1-OPS), so nothing here names an exporter or a vendor.
//
// Attributes carry IDs and codes only, never a caller's number, name or words (12).

import { type Attributes, type Span, SpanStatusCode, trace } from '@opentelemetry/api';

/** The tracer every Voice package uses. */
export const TRACER_NAME = '@devresponse/voice';

export function tracer() {
  return trace.getTracer(TRACER_NAME);
}

/**
 * Runs `work` in a new active span named `name`, ends the span when `work` settles, and marks it as
 * an error, with the exception recorded, when `work` throws. Spans opened inside `work` are its
 * children, and log lines written inside it carry its trace and span IDs (logger.ts).
 */
export function withSpan<T>(name: string, work: (span: Span) => Promise<T>, attributes?: Attributes): Promise<T> {
  return tracer().startActiveSpan(name, { attributes: attributes ?? {} }, async (span) => {
    try {
      return await work(span);
    } catch (error) {
      span.recordException(error instanceof Error ? error : String(error));
      span.setStatus({ code: SpanStatusCode.ERROR });
      throw error;
    } finally {
      span.end();
    }
  });
}
