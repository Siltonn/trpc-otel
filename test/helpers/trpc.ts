import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { context, ROOT_CONTEXT, SpanKind, trace } from '@opentelemetry/api';
import { initTRPC, TRPCError, type TRPC_ERROR_CODE_KEY } from '@trpc/server';
import { fetchRequestHandler } from '@trpc/server/adapters/fetch';
import { createHTTPHandler } from '@trpc/server/adapters/standalone';
import {
  createTRPCClient,
  httpBatchLink,
  httpBatchStreamLink,
  httpLink,
  type HTTPHeaders,
} from '@trpc/client';
import { otelLink, traceHeaders, type TraceHeadersOptions } from '../../src/client';
import {
  otelContext,
  otelMiddleware,
  type OtelMiddlewareOptions,
  type WaitUntil,
  withTraceId,
} from '../../src/server';
import { inSpan, sleep, testTracer } from './otel';

/** How long each simulated downstream call (an LLM chunk, a tick) takes. */
export const CHUNK_MS = 60;

const downstream = (name: string): Promise<void> => inSpan(name, () => sleep(CHUNK_MS));

export interface TestMeta {
  feature?: string;
}

export function createRouter(options?: OtelMiddlewareOptions<object, TestMeta>) {
  const t = initTRPC.meta<TestMeta>().create({ errorFormatter: withTraceId() });
  const procedure = t.procedure.use(otelMiddleware(options));

  return t.router({
    greet: procedure.input((v) => v as string).query(({ input }) => `hello ${input}`),
    rename: procedure.input((v) => v as string).mutation(({ input }) => ({ name: input })),
    fail: procedure
      .input((v) => v as TRPC_ERROR_CODE_KEY)
      .query(({ input }) => {
        throw new TRPCError({ code: input, message: `failed with ${input}` });
      }),
    search: procedure
      .meta({ feature: 'search' })
      .input((v) => v as { query: string; limit: number })
      .query(({ input }) => [`${input.query} result`]),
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

  /**
   * Runs one request, inside a simulated HTTP server span when asked. Always starts from the
   * root context: the fetch adapter runs in the client's process and async context, and the
   * server must not see the client's active span, just as a real server in another process.
   */
  const instrument = <T>(run: () => Promise<T>, onDone: (end: () => void) => void): Promise<T> => {
    requests++;
    if (!options.httpSpan) return context.with(ROOT_CONTEXT, run);
    const span = testTracer().startSpan(HTTP_SPAN_NAME, { kind: SpanKind.SERVER }, ROOT_CONTEXT);
    onDone(() => span.end());
    return context.with(trace.setSpan(ROOT_CONTEXT, span), run);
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

export interface ClientOptions {
  /** Put `otelLink()` first and pass `traceHeaders` to the HTTP link, as the README says. */
  otel?: boolean;
  /** Headers sent with every request. They win over the trace headers on a name clash. */
  headers?: Record<string, string>;
  /** Replaces the harness's fetch, for tests that inspect outgoing requests. */
  fetch?: typeof fetch;
}

export function createClient(
  harness: Harness,
  link: LinkName = 'httpBatchStreamLink',
  options: ClientOptions = {},
) {
  const base = { url: harness.url, fetch: options.fetch ?? harness.fetch };
  const headers = (opts: TraceHeadersOptions): HTTPHeaders => ({
    ...(options.otel ? traceHeaders(opts) : {}),
    ...options.headers,
  });
  const terminating =
    link === 'httpLink'
      ? httpLink({ ...base, headers })
      : link === 'httpBatchLink'
        ? httpBatchLink({ ...base, headers })
        : httpBatchStreamLink({ ...base, headers });
  return createTRPCClient<AppRouter>({
    links: options.otel ? [otelLink(), terminating] : [terminating],
  });
}
