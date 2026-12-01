import type { AddressInfo } from 'node:net';
import { initTRPC, TRPCError, type TRPC_ERROR_CODE_KEY } from '@trpc/server';
import { fetchRequestHandler } from '@trpc/server/adapters/fetch';
import { createHTTPServer } from '@trpc/server/adapters/standalone';
import { createTRPCClient, httpBatchLink, httpBatchStreamLink, httpLink } from '@trpc/client';
import { otelMiddleware, type OtelMiddlewareOptions } from '../../src/server';
import { inSpan, sleep } from './otel';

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
  close: () => Promise<void>;
}

/**
 * Serves the router through a real tRPC adapter. `fetch` serves it in-process through
 * `fetchRequestHandler`; `standalone` listens on a real port.
 */
export async function serve(adapter: AdapterName, router: AppRouter): Promise<Harness> {
  if (adapter === 'fetch') {
    const handle: typeof fetch = async (input, init) =>
      fetchRequestHandler({
        endpoint: '/trpc',
        req: new Request(input, init),
        router,
        createContext: () => ({}),
      });
    return { url: 'http://fetch.test/trpc', fetch: handle, close: async () => {} };
  }

  const server = createHTTPServer({ router, createContext: () => ({}) });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    fetch: globalThis.fetch,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

export type LinkName = 'httpLink' | 'httpBatchLink' | 'httpBatchStreamLink';

export function createClient(harness: Harness, link: LinkName = 'httpBatchStreamLink') {
  const opts = { url: harness.url, fetch: harness.fetch };
  const terminating =
    link === 'httpLink'
      ? httpLink(opts)
      : link === 'httpBatchLink'
        ? httpBatchLink(opts)
        : httpBatchStreamLink(opts);
  return createTRPCClient<AppRouter>({ links: [terminating] });
}
