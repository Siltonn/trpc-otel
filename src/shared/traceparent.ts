import type { SpanContext } from '@opentelemetry/api';

/**
 * Our header: one W3C traceparent per call in a batch, comma separated, in batch order. The
 * standard `traceparent` header can only describe the first call.
 */
export const TRPC_TRACEPARENT_HEADER = 'trpc-traceparent';

/** Formats a span context as a version 00 W3C traceparent value. */
export function formatTraceparent(spanContext: SpanContext): string {
  const flags = (spanContext.traceFlags & 0xff).toString(16).padStart(2, '0');
  return `00-${spanContext.traceId}-${spanContext.spanId}-${flags}`;
}
