import {
  context,
  diag,
  SpanKind,
  SpanStatusCode,
  trace,
  type Span,
  type Tracer,
  type TracerProvider,
} from '@opentelemetry/api';
import type { TRPCLink } from '@trpc/client';
import type { AnyTRPCRouter } from '@trpc/server';
import { observable } from '@trpc/server/observable';
import {
  ATTR_ERROR_TYPE,
  ATTR_RPC_METHOD,
  ATTR_RPC_STATUS_CODE,
  ATTR_RPC_SYSTEM_NAME,
  ATTR_TRPC_PROCEDURE_TYPE,
  ATTR_TRPC_STREAM_CHUNKS,
  ATTR_TRPC_STREAM_OUTCOME,
  RPC_SYSTEM_TRPC,
} from '../shared/attributes';
import { isAsyncIterable, traceStream, type StreamOutcome } from '../shared/stream';
import { setOperationContext } from './context';

const TRACER_NAME = 'trpc-otel';

export interface OtelLinkOptions {
  /** Defaults to the globally registered provider. */
  tracerProvider?: TracerProvider;
}

/**
 * A tRPC link that wraps each operation in a CLIENT span. Put it first in `links`, and pass
 * `traceHeaders` to the HTTP link's `headers` option so the server can continue the trace.
 */
export function otelLink<TRouter extends AnyTRPCRouter = AnyTRPCRouter>(
  options: OtelLinkOptions = {},
): TRPCLink<TRouter> {
  let tracer: Tracer | undefined;
  const getTracer = (): Tracer =>
    (tracer ??= (options.tracerProvider ?? trace.getTracerProvider()).getTracer(TRACER_NAME));

  return () =>
    ({ op, next }) =>
      observable((observer) => {
        let span: Span;
        let startedAt: number;
        const parent = context.active();
        try {
          startedAt = performance.now();
          span = getTracer().startSpan(
            op.path,
            {
              kind: SpanKind.CLIENT,
              attributes: {
                [ATTR_RPC_SYSTEM_NAME]: RPC_SYSTEM_TRPC,
                [ATTR_RPC_METHOD]: op.path,
                [ATTR_TRPC_PROCEDURE_TYPE]: op.type,
              },
            },
            parent,
          );
        } catch (ownError) {
          diag.warn('trpc-otel: failed to start client span', ownError);
          const passthrough = next(op).subscribe(observer);
          return () => passthrough.unsubscribe();
        }
        const spanContext = trace.setSpan(parent, span);
        setOperationContext(op, spanContext);

        const isSubscription = op.type === 'subscription';
        let ended = false;
        let handedOff = false;
        let chunks = 0;
        const end = (outcome: StreamOutcome, error?: unknown): void => {
          if (ended || handedOff) return;
          ended = true;
          try {
            if (isSubscription) {
              span.setAttribute(ATTR_TRPC_STREAM_CHUNKS, chunks);
              span.setAttribute(ATTR_TRPC_STREAM_OUTCOME, outcome);
            }
            if (outcome === 'error') recordClientError(span, error);
          } catch (ownError) {
            diag.warn('trpc-otel: failed to record client result', ownError);
          } finally {
            span.end();
          }
        };

        const subscription = context
          .with(spanContext, () => next(op))
          .subscribe({
            next(value) {
              let forwarded = value;
              try {
                const result = value.result as { type?: string; data?: unknown };
                if (isSubscription) {
                  if (result.type === undefined || result.type === 'data') chunks++;
                } else if (!ended && isAsyncIterable(result.data)) {
                  // Streamed query or mutation: the span ends with the stream, not the response.
                  const data = traceStream(result.data, span, spanContext, {
                    recordError: recordClientError,
                    signal: op.signal ?? undefined,
                    startedAt,
                  });
                  handedOff = true;
                  forwarded = {
                    ...value,
                    result: { ...value.result, data } as typeof value.result,
                  };
                }
              } catch (ownError) {
                diag.warn('trpc-otel: failed to wrap client result', ownError);
              }
              observer.next(forwarded);
            },
            error(error) {
              end('error', error);
              observer.error(error);
            },
            complete() {
              end('completed');
              observer.complete();
            },
          });

        return () => {
          // Unsubscribing before the result arrives (an aborted call, a closed subscription).
          end('cancelled');
          subscription.unsubscribe();
        };
      });
}

/**
 * From the client's point of view every failure is an error. `rpc.status_code` is the tRPC
 * error code when the server sent one; network failures only get `error.type`.
 */
function recordClientError(span: Span, error: unknown): void {
  const code = trpcErrorCode(error);
  if (code !== undefined) span.setAttribute(ATTR_RPC_STATUS_CODE, code);
  span.setAttribute(ATTR_ERROR_TYPE, code ?? errorName(error));
  span.recordException(error instanceof Error ? error : String(error));
  span.setStatus({
    code: SpanStatusCode.ERROR,
    message: error instanceof Error ? error.message : String(error),
  });
}

/** Structural read of `TRPCClientError.data.code`, so no runtime import of `@trpc/client`. */
function trpcErrorCode(error: unknown): string | undefined {
  const data = (error as { data?: { code?: unknown } } | null)?.data;
  return typeof data?.code === 'string' ? data.code : undefined;
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}
