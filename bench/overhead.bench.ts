// Per-call overhead of otelMiddleware, measured through createCaller so no network or
// serialization hides it. Runs against the built package: `pnpm bench` builds first.
import { context, propagation, ProxyTracerProvider, type TracerProvider } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { ExportResultCode, W3CTraceContextPropagator } from '@opentelemetry/core';
import {
  type SpanExporter,
  SimpleSpanProcessor,
  TracerProvider as SdkTracerProvider,
} from '@opentelemetry/sdk-trace';
import { initTRPC } from '@trpc/server';
import { Bench } from 'tinybench';
import { otelContext, otelMiddleware } from 'trpc-otel/server';

// What a user's process has: an async context manager and the W3C propagator.
context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
propagation.setGlobalPropagator(new W3CTraceContextPropagator());

/** Accepts spans and drops them, so export cost does not distort the numbers. */
const discard: SpanExporter = {
  export: (_spans, done) => done({ code: ExportResultCode.SUCCESS }),
  shutdown: async () => {},
};
const recording = new SdkTracerProvider({
  spanProcessors: [new SimpleSpanProcessor({ exporter: discard })],
});
// A provider with no SDK behind it: what users get when they have not registered one.
const noSdk = new ProxyTracerProvider();

function makeCaller(tracerProvider?: TracerProvider) {
  const t = initTRPC.create();
  const procedure = tracerProvider
    ? t.procedure.use(otelMiddleware({ tracerProvider }))
    : t.procedure;
  const router = t.router({
    hello: procedure.query(() => 'world'),
    stream: procedure.query(async function* () {
      for (let i = 0; i < 10; i++) yield i;
    }),
  });
  const headers = new Headers({
    'trpc-traceparent': '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01',
  });
  return t.createCallerFactory(router)({ ...otelContext({ headers }) });
}

const plain = makeCaller();
const withoutSdk = makeCaller(noSdk);
const withSdk = makeCaller(recording);

async function drain(iterable: AsyncIterable<number>): Promise<void> {
  for await (const _ of iterable) {
    // consume
  }
}

const suites: [string, Record<string, () => Promise<unknown>>][] = [
  [
    'query',
    {
      'no middleware': () => plain.hello(),
      'otelMiddleware, no SDK registered': () => withoutSdk.hello(),
      'otelMiddleware, recording span + trpc-traceparent': () => withSdk.hello(),
    },
  ],
  [
    'streamed query, 10 chunks',
    {
      'no middleware': async () => drain(await plain.stream()),
      'otelMiddleware, no SDK registered': async () => drain(await withoutSdk.stream()),
      'otelMiddleware, recording span + trpc-traceparent': async () =>
        drain(await withSdk.stream()),
    },
  ],
];

for (const [name, tasks] of suites) {
  const bench = new Bench({ name, time: 1000, warmupTime: 200 });
  for (const [task, fn] of Object.entries(tasks)) bench.add(task, fn);
  await bench.run();
  const baseline = bench.tasks[0]?.result;
  const baselineUs = baseline && 'latency' in baseline ? baseline.latency.mean * 1000 : Number.NaN;
  console.log(`\n${name}`);
  console.table(
    bench.tasks.map((t) => {
      const r = t.result;
      const meanUs = r && 'latency' in r ? r.latency.mean * 1000 : Number.NaN;
      return {
        task: t.name,
        'mean (µs)': meanUs.toFixed(2),
        'added (µs)': (meanUs - baselineUs).toFixed(2),
        'ops/s': r && 'throughput' in r ? Math.round(r.throughput.mean) : '-',
      };
    }),
  );
}
