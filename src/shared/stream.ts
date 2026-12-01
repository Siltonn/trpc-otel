import { context, diag, type Context, type Span } from '@opentelemetry/api';
import {
  ATTR_TRPC_STREAM_CHUNKS,
  ATTR_TRPC_STREAM_FIRST_CHUNK_MS,
  ATTR_TRPC_STREAM_OUTCOME,
} from '../shared/attributes';

export type StreamOutcome = 'completed' | 'cancelled' | 'error';

/** Registers a promise the platform must wait for before shutting down, such as `ctx.waitUntil`. */
export type WaitUntil = (promise: Promise<unknown>) => void;

export interface TraceStreamOptions {
  /** Records an error thrown by the stream on the span. Server and client apply different rules. */
  recordError: (span: Span, error: unknown) => void;
  /** When it aborts, the span ends as cancelled even if nobody consumes the stream. */
  signal?: AbortSignal | undefined;
  /** Serverless platforms: keeps the runtime alive until the stream has ended. */
  waitUntil?: WaitUntil | undefined;
  /** `performance.now()` at the moment the span started. */
  startedAt: number;
}

export function isAsyncIterable(value: unknown): value is AsyncIterable<unknown> {
  return (
    value != null &&
    (typeof value === 'object' || typeof value === 'function') &&
    typeof (value as Record<symbol, unknown>)[Symbol.asyncIterator] === 'function'
  );
}

/**
 * Wraps a streamed result so the span stays open until the stream completes, fails or is
 * cancelled, and every pull runs inside the span's context. Shared by the server middleware
 * (procedure spans) and the client link (client spans of streamed queries).
 */
export function traceStream<T>(
  iterable: AsyncIterable<T>,
  span: Span,
  spanContext: Context,
  options: TraceStreamOptions,
): AsyncIterable<T> {
  let ended = false;
  let chunks = 0;
  let resolveEnded!: () => void;
  const endedPromise = new Promise<void>((resolve) => {
    resolveEnded = resolve;
  });

  const onAbort = (): void => end('cancelled');

  function end(outcome: StreamOutcome, error?: unknown): void {
    if (ended) return;
    ended = true;
    try {
      options.signal?.removeEventListener('abort', onAbort);
      span.setAttribute(ATTR_TRPC_STREAM_CHUNKS, chunks);
      span.setAttribute(ATTR_TRPC_STREAM_OUTCOME, outcome);
      if (outcome === 'error') options.recordError(span, error);
    } catch (ownError) {
      diag.warn('trpc-otel: failed to record stream result', ownError);
    } finally {
      span.end();
      resolveEnded();
    }
  }

  function onChunk(): void {
    chunks++;
    if (chunks === 1 && span.isRecording()) {
      span.setAttribute(
        ATTR_TRPC_STREAM_FIRST_CHUNK_MS,
        Math.round(performance.now() - options.startedAt),
      );
    }
  }

  if (options.waitUntil) {
    try {
      options.waitUntil(endedPromise);
    } catch (ownError) {
      diag.warn('trpc-otel: waitUntil threw', ownError);
    }
  }

  if (options.signal?.aborted) {
    end('cancelled');
  } else {
    options.signal?.addEventListener('abort', onAbort, { once: true });
  }

  return {
    [Symbol.asyncIterator](): AsyncIterator<T> {
      const iterator = iterable[Symbol.asyncIterator]();
      return {
        async next(...args: [] | [unknown]): Promise<IteratorResult<T>> {
          try {
            const result = await context.with(spanContext, () => iterator.next(...args));
            if (result.done) end('completed');
            else onChunk();
            return result;
          } catch (error) {
            end('error', error);
            throw error;
          }
        },
        async return(value?: unknown): Promise<IteratorResult<T>> {
          try {
            const result = await context.with(spanContext, () => iterator.return?.(value));
            return result ?? { done: true, value: value as T };
          } finally {
            end('cancelled');
          }
        },
        async throw(error?: unknown): Promise<IteratorResult<T>> {
          if (!iterator.throw) {
            end('error', error);
            throw error;
          }
          const throwInto = iterator.throw.bind(iterator);
          try {
            // The generator may catch the error and keep going, so only end on done or rejection.
            const result = await context.with(spanContext, () => throwInto(error));
            if (result.done) end('completed');
            else onChunk();
            return result;
          } catch (thrown) {
            end('error', thrown);
            throw thrown;
          }
        },
      };
    },
  };
}
