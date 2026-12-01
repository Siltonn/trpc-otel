import { trace } from '@opentelemetry/api';
import { initTRPC, TRPCError } from '@trpc/server';
import { createExpressMiddleware } from '@trpc/server/adapters/express';
import express from 'express';
import { otelContext, otelMiddleware, withTraceId } from 'trpc-otel/server';

const t = initTRPC.create({ errorFormatter: withTraceId() });

// The basic setup is this one line. otelContext() in createContext below adds per-call
// linking inside batches.
const procedure = t.procedure.use(otelMiddleware());

const tracer = trace.getTracer('example');
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const router = t.router({
  greet: procedure.input((value) => String(value)).query(({ input }) => `hello ${input}`),
  slow: procedure.query(() =>
    // Spans created inside a procedure become its children.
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

export type AppRouter = typeof router;

const app = express();
app.use(
  '/trpc',
  createExpressMiddleware({
    router,
    createContext: ({ req }) => ({ ...otelContext({ headers: req.headers }) }),
  }),
);

const port = Number(process.env.PORT ?? 3000);
app.listen(port, () => console.log(`listening on http://localhost:${port}/trpc`));
