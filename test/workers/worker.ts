// A tRPC service on the Cloudflare Workers local runtime, traced by trpc-otel with
// @microlabs/otel-cf-workers as the SDK. Started by workers.test.ts through `wrangler dev`.
import { instrument } from '@microlabs/otel-cf-workers';
import { trace } from '@opentelemetry/api';
import { initTRPC } from '@trpc/server';
import { fetchRequestHandler } from '@trpc/server/adapters/fetch';
import { otelContext, otelMiddleware } from '../../src/server';

// Keep in sync with CHUNK_MS in workers.test.ts. A Worker module may only export handlers.
const CHUNK_MS = 100;

interface Env {
  OTLP_URL: string;
}

interface ExecutionContextLike {
  waitUntil(promise: Promise<unknown>): void;
}

const t = initTRPC.create();
const procedure = t.procedure.use(otelMiddleware());
const tracer = trace.getTracer('workers-test');
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const downstream = (name: string) =>
  tracer.startActiveSpan(name, async (span) => {
    await sleep(CHUNK_MS);
    span.end();
  });

const router = t.router({
  plain: procedure.query(async () => {
    await downstream('db.query');
    return 'ok';
  }),
  chat: procedure.query(async function* () {
    for (let i = 0; i < 3; i++) {
      await downstream(`llm.chunk.${i}`);
      yield i;
    }
  }),
});

export type WorkerRouter = typeof router;

const handler = {
  fetch(req: Request, _env: Env, ctx: ExecutionContextLike): Promise<Response> {
    // `?nowait` leaves waitUntil out, to show what it protects against.
    const withWaitUntil = !new URL(req.url).searchParams.has('nowait');
    return fetchRequestHandler({
      endpoint: '/trpc',
      req,
      router,
      createContext: () =>
        otelContext({
          headers: req.headers,
          waitUntil: withWaitUntil ? (promise) => ctx.waitUntil(promise) : undefined,
        }),
    });
  },
};

export default instrument(handler, (env: Env) => ({
  exporter: { url: env.OTLP_URL },
  service: { name: 'trpc-otel-workers-test' },
}));
