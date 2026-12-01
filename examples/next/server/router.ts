import { trace } from '@opentelemetry/api';
import { initTRPC, TRPCError } from '@trpc/server';
import { otelMiddleware, withTraceId } from 'trpc-otel/server';

const t = initTRPC.create({ errorFormatter: withTraceId() });
const procedure = t.procedure.use(otelMiddleware());

const tracer = trace.getTracer('example');
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export const appRouter = t.router({
  greet: procedure.input((value) => String(value)).query(({ input }) => `hello ${input}`),
  slow: procedure.query(() =>
    tracer.startActiveSpan('db.query', async (span) => {
      await sleep(50);
      span.end();
      return 'done';
    }),
  ),
  chat: procedure.query(async function* () {
    for (const word of ['streamed', 'with', 'tracing']) {
      await sleep(50);
      yield word;
    }
  }),
  fail: procedure.query(() => {
    throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: 'something broke' });
  }),
});

export type AppRouter = typeof appRouter;
