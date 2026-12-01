// A tRPC API whose procedures cover the five questions the recipes answer: a slow procedure with
// database child spans, caller errors (NOT_FOUND), server errors (INTERNAL_SERVER_ERROR, TIMEOUT)
// and a streamed procedure.
import { trace } from '@opentelemetry/api';
import { initTRPC, TRPCError } from '@trpc/server';
import { createHTTPServer } from '@trpc/server/adapters/standalone';
import { otelContext, otelMiddleware, withTraceId } from 'trpc-otel/server';

const t = initTRPC.create({ errorFormatter: withTraceId() });
const procedure = t.procedure.use(otelMiddleware());

const tracer = trace.getTracer('example');
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const around = (ms: number) => ms + Math.round(Math.random() * ms * 0.5);
const step = (name: string, ms: number) =>
  tracer.startActiveSpan(name, async (span) => {
    await sleep(around(ms));
    span.end();
  });

const router = t.router({
  user: t.router({
    byId: procedure
      .input((value) => Number(value))
      .query(async ({ input }) => {
        await step('db.users.find', 15);
        if (input % 4 === 0)
          throw new TRPCError({ code: 'NOT_FOUND', message: `user ${input} not found` });
        return { id: input, name: `user-${input}` };
      }),
  }),
  search: t.router({
    products: procedure
      .input((value) => String(value))
      .query(async ({ input }) => {
        await step('cache.get', 5);
        await step('db.products.search', 260);
        await step('rank.results', 40);
        return [`${input}-1`, `${input}-2`];
      }),
  }),
  checkout: t.router({
    create: procedure
      .input((value) => Number(value))
      .mutation(async ({ input }) => {
        await step('db.orders.insert', 30);
        await step('http.payments.charge', 60);
        if (input % 5 === 0) {
          throw new TRPCError({
            code: 'INTERNAL_SERVER_ERROR',
            message: 'payment provider returned 502',
          });
        }
        if (input % 7 === 0)
          throw new TRPCError({ code: 'TIMEOUT', message: 'payment provider timed out' });
        return { orderId: `ord_${input}` };
      }),
  }),
  ai: t.router({
    chat: procedure.query(async function* () {
      for (let i = 0; i < 5; i++) {
        await step('llm.chunk', 80);
        yield `token-${i}`;
      }
    }),
  }),
});

export type AppRouter = typeof router;

const port = Number(process.env.PORT ?? 3077);
createHTTPServer({
  router,
  createContext: ({ req }) => ({ ...otelContext({ headers: req.headers }) }),
}).listen(port);
console.log(`api listening on http://127.0.0.1:${port}`);
