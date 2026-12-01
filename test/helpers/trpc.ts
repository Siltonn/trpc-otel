import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { context, SpanKind, trace } from '@opentelemetry/api';
import { initTRPC, TRPCError, type TRPC_ERROR_CODE_KEY } from '@trpc/server';
import { fetchRequestHandler } from '@trpc/server/adapters/fetch';
import { createHTTPHandler } from '@trpc/server/adapters/standalone';
import {
  createTRPCClient,
  httpBatchLink,
  httpBatchStreamLink,
  httpLink,
  type HTTPHeaders,
  type Operation,
} from '@trpc/client';
import {
  otelContext,
  otelMiddleware,
  type OtelMiddlewareOptions,
  type WaitUntil,
} from '../../src/server';
import { inSpan, sleep, testTracer } from './otel';

/** How long each simulated downstream call (an LLM chunk, a tick) takes. */
export const CHUNK_MS = 60;

const downstream = (name: string): Promise<void> => inSpan(name, () => sleep(CHUNK_MS));

export function createRouter(options?: OtelMiddlewareOptions) {
  const t = initTRPC.create();
  const procedure = t.procedure.use(otelMiddleware(options));

  return t.router({
    greet: procedure.input((v) => v as string).query(({ input }) => `hello ${input}`),
    rename: procedure.input((v) => v as string).mutation(({ input }) => ({ name: input })),
    fail: procedure
      .input((v) => v as TRPC_ERROR_CODE_KEY)
      .query(({ input }) => {
        throw new TRPCError({ code: input, message: `failed with ${input}` });
      }),
    crash: procedure.query(() => {
      throw new Error('plain error');
    }),
    chat: procedure.query(async function* () {
      for (let i = 0; i < 3; i++) {
        await downstream(`llm.chunk.${i}`);
        yield i;
      }
    }),
    chatFail: procedure.query(async function* () {
      await downstream('llm.chunk.0');
      yield 0;
      throw new Error('upstream died mid-stream');
    }),
    ticks: procedure.subscription(async function* ({ signal }) {
      for (let i = 0; i < 100; i++) {
        if (signal?.aborted) return;
        await downstream(`tick.${i}`);
        yield i;
      }
    }),
  });
}

export type AppRouter = ReturnType<typeof createRouter>;

export type AdapterName = 'fetch' | 'standalone';
export const adapters: AdapterName[] = ['fetch', 'standalone'];

export interface Harness {
  url: string;
  fetch: typeof fetch;
  /** Number of HTTP requests the server has received. */
  requests: () => number;
  close: () => Promise<void>;
}

export interface ServeOptions {
  /** Pass the request headers (and `waitUntil`) through `otelContext()`. Default true. */
  otelContext?: boolean;
  /** Simulates HTTP instrumentation: each request runs inside an active SERVER span. */
  httpSpan?: boolean;
  waitUntil?: WaitUntil;
}

/** Name of the span `httpSpan: true` creates around each request. */
export const HTTP_SPAN_NAME = 'http.server';

/**
 * Serves the router through a real tRPC adapter. `fetch` serves it in-process through
 * `fetchRequestHandler`; `standalone` listens on a real port.
 */
export async function serve(
  adapter: AdapterName,
  router: AppRouter,
  options: ServeOptions = {},
): Promise<Harness> {
  const withOtelContext = options.otelContext ?? true;
  let requests = 0;
  const createContext = (headers: Headers | Record<string, string | string[] | undefined>) =>
    withOtelContext ? otelContext({ headers, waitUntil: options.waitUntil }) : {};

  /** Runs one request, inside a simulated HTTP server span when asked. */
  const instrument = <T>(run: () => Promise<T>, onDone: (end: () => void) => void): Promise<T> => {
    requests++;
    if (!options.httpSpan) return run();
    const span = testTracer().startSpan(HTTP_SPAN_NAME, { kind: SpanKind.SERVER });
    onDone(() => span.end());
    return context.with(trace.setSpan(context.active(), span), run);
  };

  if (adapter === 'fetch') {
    const handle: typeof fetch = async (input, init) =>
      instrument(
        () =>
          fetchRequestHandler({
            endpoint: '/trpc',
            req: new Request(input, init),
            router,
            createContext: ({ req }) => createContext(req.headers),
          }),
        // Like real HTTP instrumentation on Workers, the span ends when the handler returns.
        (end) => queueMicrotask(end),
      );
    return {
      url: 'http://fetch.test/trpc',
      fetch: handle,
      requests: () => requests,
      close: async () => {},
    };
  }

  const handler = createHTTPHandler({
    router,
    createContext: ({ req }) => createContext(req.headers),
  });
  const server = createServer((req, res) => {
    void instrument(
      () => Promise.resolve(handler(req, res)),
      (end) => res.once('close', end),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    fetch: globalThis.fetch,
    requests: () => requests,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

export type LinkName = 'httpLink' | 'httpBatchLink' | 'httpBatchStreamLink';

/**
 * Stand-in for the client entry (PR 4): each call can carry a `traceparent` in its
 * operation context, and the headers callback writes `trpc-traceparent` in batch order plus
 * the standard `traceparent` for the first call.
 */
function manualTraceHeaders(ops: Operation[]): HTTPHeaders {
  const values = ops.map((op) => (op.context['traceparent'] as string | undefined) ?? '');
  const headers: Record<string, string> = {};
  if (values.some(Boolean)) headers['trpc-traceparent'] = values.join(',');
  if (values[0]) headers['traceparent'] = values[0];
  return headers;
}

export interface ClientOptions {
  /** Extra headers sent with every request; they replace the generated trace headers. */
  headers?: Record<string, string>;
}

export function createClient(
  harness: Harness,
  link: LinkName = 'httpBatchStreamLink',
  options: ClientOptions = {},
) {
  const base = { url: harness.url, fetch: harness.fetch };
  const terminating =
    link === 'httpLink'
      ? httpLink({ ...base, headers: ({ op }) => headersFor([op], options) })
      : link === 'httpBatchLink'
        ? httpBatchLink({ ...base, headers: ({ opList }) => headersFor(opList, options) })
        : httpBatchStreamLink({ ...base, headers: ({ opList }) => headersFor(opList, options) });
  return createTRPCClient<AppRouter>({ links: [terminating] });
}

function headersFor(ops: readonly Operation[], options: ClientOptions): HTTPHeaders {
  return { ...manualTraceHeaders([...ops]), ...options.headers };
}
