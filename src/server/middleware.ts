import {
  context,
  diag,
  SpanKind,
  trace,
  type Span,
  type Tracer,
  type TracerProvider,
} from '@opentelemetry/api';
import type { TRPCProcedureType } from '@trpc/server';
import {
  ATTR_RPC_METHOD,
  ATTR_RPC_SYSTEM_NAME,
  ATTR_TRPC_PROCEDURE_TYPE,
  RPC_SYSTEM_TRPC,
} from '../shared/attributes';
import { defaultIsError, recordError, type IsError } from './errors';
import { isAsyncIterable, traceStream } from './stream';

const TRACER_NAME = 'trpc-otel';

export interface OtelMiddlewareOptions {
  /**
   * Decides whether a TRPCError counts as a server error. Server errors get `error.type`,
   * an exception event and the ERROR status. By default the codes that map to HTTP 5xx,
   * plus TIMEOUT, count. `rpc.status_code` is written either way.
   */
  isError?: IsError;
  /** Defaults to the globally registered provider. */
  tracerProvider?: TracerProvider;
}

/**
 * The subset of tRPC's middleware arguments this package reads. Field types come from tRPC's
 * public exports; the shape itself is structural, so it works on any procedure whatever its
 * context or meta. `TResult` is inferred from tRPC's `next`.
 */
export interface OtelMiddlewareArgs<TResult> {
  path: string;
  type: TRPCProcedureType;
  signal?: AbortSignal | undefined;
  next: () => Promise<TResult>;
}

export type OtelMiddleware = <TResult>(opts: OtelMiddlewareArgs<TResult>) => Promise<TResult>;

/**
 * The only fields of tRPC's middleware result this package reads or writes. tRPC does not
 * export its `MiddlewareResult` type publicly, so this stays structural.
 */
interface MiddlewareResultLike {
  ok: boolean;
  data?: unknown;
  error?: unknown;
}

/**
 * Creates a tRPC middleware that wraps each procedure call in a SERVER span. Use it as the
 * first middleware on your base procedure: `t.procedure.use(otelMiddleware())`.
 */
export function otelMiddleware(options: OtelMiddlewareOptions = {}): OtelMiddleware {
  const isError = options.isError ?? defaultIsError;
  let tracer: Tracer | undefined;
  const getTracer = (): Tracer =>
    (tracer ??= (options.tracerProvider ?? trace.getTracerProvider()).getTracer(TRACER_NAME));

  return async function otelTrpcMiddleware<TResult>(
    opts: OtelMiddlewareArgs<TResult>,
  ): Promise<TResult> {
    let span: Span;
    let startedAt: number;
    const parent = context.active();
    try {
      startedAt = performance.now();
      span = getTracer().startSpan(
        opts.path,
        {
          kind: SpanKind.SERVER,
          attributes: {
            [ATTR_RPC_SYSTEM_NAME]: RPC_SYSTEM_TRPC,
            [ATTR_RPC_METHOD]: opts.path,
            [ATTR_TRPC_PROCEDURE_TYPE]: opts.type,
          },
        },
        parent,
      );
    } catch (ownError) {
      diag.warn('trpc-otel: failed to start span', ownError);
      return opts.next();
    }
    const spanContext = trace.setSpan(parent, span);

    let result: TResult;
    try {
      result = await context.with(spanContext, opts.next);
    } catch (error) {
      // tRPC normally turns errors into { ok: false }, but a middleware below us may reject.
      safely(() => recordError(span, error, isError));
      span.end();
      throw error;
    }

    let handedOff = false;
    try {
      const outcome = result as MiddlewareResultLike;
      if (!outcome.ok) {
        recordError(span, outcome.error, isError);
      } else if (isAsyncIterable(outcome.data)) {
        const data = traceStream(outcome.data, span, spanContext, {
          isError,
          signal: opts.signal,
          startedAt,
        });
        handedOff = true;
        // Spread keeps tRPC's `marker` field.
        return { ...outcome, data } as TResult;
      }
    } catch (ownError) {
      diag.warn('trpc-otel: failed to record procedure result', ownError);
    } finally {
      if (!handedOff) span.end();
    }
    return result;
  };
}

function safely(fn: () => void): void {
  try {
    fn();
  } catch (ownError) {
    diag.warn('trpc-otel: failed to record error', ownError);
  }
}
