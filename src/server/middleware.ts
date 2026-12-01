import {
  context,
  diag,
  SpanKind,
  trace,
  type Context,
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
import { readOtelContext, type OtelContextOptions, type WaitUntil } from './context';
import { defaultIsError, recordError, type IsError } from './errors';
import { resolveParent, type RemoteContextMode, type ResolvedParent } from './remote';
import { isAsyncIterable, traceStream } from '../shared/stream';

const TRACER_NAME = 'trpc-otel';

export interface OtelMiddlewareOptions {
  /**
   * How to treat trace context sent by the client (`traceparent` / `trpc-traceparent`).
   * - `parent` (default): continue the client's trace.
   * - `link`: start a new trace with a span link to the client span. Use it for public APIs
   *   whose callers you do not trust.
   * - `ignore`: do not read it.
   *
   * When a span is already active, typically from HTTP instrumentation, it always stays the
   * parent and the client span is added as a link. Needs `otelContext()` in `createContext`.
   */
  remoteContext?: RemoteContextMode;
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
  /** Read only for what `otelContext()` stored under its symbol key. */
  ctx?: unknown;
  /** Position of this call in a batch request; tRPC passes it from 11.10.0. */
  batchIndex?: number;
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
  const remoteContext = options.remoteContext ?? 'parent';
  let tracer: Tracer | undefined;
  const getTracer = (): Tracer =>
    (tracer ??= (options.tracerProvider ?? trace.getTracerProvider()).getTracer(TRACER_NAME));

  return async function otelTrpcMiddleware<TResult>(
    opts: OtelMiddlewareArgs<TResult>,
  ): Promise<TResult> {
    let span: Span;
    let startedAt: number;
    let waitUntil: WaitUntil | undefined;
    let parent = context.active();
    try {
      startedAt = performance.now();
      const info = readOtelContext(opts.ctx);
      waitUntil = info?.waitUntil;
      const resolved = safeResolveParent(parent, remoteContext, info, opts.batchIndex);
      parent = resolved.parent;
      span = getTracer().startSpan(
        opts.path,
        {
          kind: SpanKind.SERVER,
          links: resolved.links,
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
          recordError: (target, error) => recordError(target, error, isError),
          signal: opts.signal,
          waitUntil,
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

function safeResolveParent(
  active: Context,
  mode: RemoteContextMode,
  info: OtelContextOptions | undefined,
  batchIndex: number | undefined,
): ResolvedParent {
  try {
    return resolveParent(active, mode, info?.headers, batchIndex ?? 0);
  } catch (ownError) {
    diag.warn('trpc-otel: failed to read the client trace context', ownError);
    return { parent: active, links: [] };
  }
}

function safely(fn: () => void): void {
  try {
    fn();
  } catch (ownError) {
    diag.warn('trpc-otel: failed to record error', ownError);
  }
}
