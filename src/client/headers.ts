import { diag, isSpanContextValid, propagation, trace } from '@opentelemetry/api';
import { formatTraceparent, TRPC_TRACEPARENT_HEADER } from '../shared/traceparent';
import type { Operation } from '@trpc/client';
import { getOperationContext } from './context';

/**
 * What tRPC passes to an HTTP link's `headers` callback: `httpLink` passes `{ op }`,
 * `httpBatchLink` and `httpBatchStreamLink` pass `{ opList }`.
 */
export type TraceHeadersOptions = { op: Operation } | { opList: readonly Operation[] };

/**
 * Trace headers for the operations in one HTTP request. Writes the standard headers of the
 * global propagator (`traceparent` for W3C) for the first operation, and `trpc-traceparent`
 * with one entry per operation in batch order. Returns `{}` when no operation has a span,
 * so it merges safely with your own headers:
 *
 * ```ts
 * httpBatchLink({ url, headers: (opts) => ({ ...authHeaders(), ...traceHeaders(opts) }) })
 * ```
 */
export function traceHeaders(options: TraceHeadersOptions): Record<string, string> {
  try {
    const ops = 'opList' in options ? options.opList : [options.op];
    const contexts = ops.map((op) => getOperationContext(op));
    const entries = contexts.map((ctx) => {
      const spanContext = ctx && trace.getSpanContext(ctx);
      return spanContext && isSpanContextValid(spanContext) ? formatTraceparent(spanContext) : '';
    });
    if (!entries.some(Boolean)) return {};

    const headers: Record<string, string> = {};
    const first = contexts[0];
    if (first && entries[0]) propagation.inject(first, headers);
    headers[TRPC_TRACEPARENT_HEADER] = entries.join(',');
    return headers;
  } catch (ownError) {
    diag.warn('trpc-otel: failed to build trace headers', ownError);
    return {};
  }
}
