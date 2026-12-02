import { isSpanContextValid, trace, type Span } from '@opentelemetry/api';
import type { TRPCDefaultErrorShape, TRPCErrorFormatter, TRPCErrorShape } from '@trpc/server';

/**
 * The trace id of the span that recorded each error. errorFormatter runs after the procedure
 * span has ended, and tRPC hands it the same error object (or one whose `cause` is the error
 * a stream threw), so the error object is the key.
 */
const traceIds = new WeakMap<object, string>();

/** Called by the middleware for every error it records. */
export function rememberTraceId(error: unknown, span: Span): void {
  if (error === null || (typeof error !== 'object' && typeof error !== 'function')) return;
  const spanContext = span.spanContext();
  if (isSpanContextValid(spanContext)) traceIds.set(error, spanContext.traceId);
}

/**
 * The trace id for an error: the procedure span's, or, for errors raised before any procedure
 * ran (unknown path, unparsable request), the active span's, typically the HTTP span.
 */
export function traceIdFor(error: unknown): string | undefined {
  if (error !== null && typeof error === 'object') {
    const own = traceIds.get(error);
    if (own) return own;
    const cause = (error as { cause?: unknown }).cause;
    if (cause !== null && typeof cause === 'object') {
      const fromCause = traceIds.get(cause);
      if (fromCause) return fromCause;
    }
  }
  const active = trace.getActiveSpan()?.spanContext();
  return active && isSpanContextValid(active) ? active.traceId : undefined;
}

/**
 * tRPC's errorFormatter options, for any context. tRPC does not export the options type by
 * name, so it is read from `TRPCErrorFormatter`.
 */
export type ErrorFormatterOptionsLike = Parameters<TRPCErrorFormatter<unknown, TRPCErrorShape>>[0];

/** What `withTraceId` adds to the error shape's `data`. */
export interface TraceIdData {
  /** The trace id of the failed call, when one was recorded. */
  traceId?: string;
}

export type WithTraceId<TShape extends { data: object }> = TShape & { data: TraceIdData };

/**
 * An errorFormatter that adds the trace id of the failed call to `shape.data.traceId`, so a
 * user's bug report can be matched to its trace. Pass your own formatter to wrap it:
 *
 * ```ts
 * initTRPC.create({ errorFormatter: withTraceId() })
 * initTRPC.create({ errorFormatter: withTraceId(({ shape }) => ({ ...shape, data: { ...shape.data, extra } })) })
 * ```
 *
 * Procedures that define their own `.errors()` formatter bypass the root errorFormatter, so
 * this has no effect on them.
 */
export function withTraceId(): <TOptions extends ErrorFormatterOptionsLike>(
  options: TOptions,
) => WithTraceId<TRPCDefaultErrorShape>;
export function withTraceId<
  TOptions extends ErrorFormatterOptionsLike,
  TShape extends { data: object },
>(formatter: (options: TOptions) => TShape): (options: TOptions) => WithTraceId<TShape>;
export function withTraceId(
  formatter?: (options: ErrorFormatterOptionsLike) => { data: object },
): (options: ErrorFormatterOptionsLike) => { data: object } {
  return (options) => {
    const shape = formatter ? formatter(options) : options.shape;
    let traceId: string | undefined;
    try {
      traceId = traceIdFor(options.error);
    } catch {
      // Never let tracing break error responses.
    }
    return traceId ? { ...shape, data: { ...shape.data, traceId } } : shape;
  };
}
