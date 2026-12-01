// v0.1 acceptance check (docs/plan.md §14): build the Next.js example for production, start
// it, call it over real HTTP through trpc-otel/client, and check the trace it exports.
//
//   pnpm verify:next
//
// Needs the package built first (`pnpm verify:next` runs tsdown). Exits 1 if a check fails.
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { context, propagation, SpanKind, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { W3CTraceContextPropagator } from '@opentelemetry/core';
import {
  InMemorySpanExporter,
  type ReadableSpan,
  SimpleSpanProcessor,
  TracerProvider,
} from '@opentelemetry/sdk-trace';
import { createTRPCClient, httpBatchStreamLink, type TRPCClientError } from '@trpc/client';
import { otelLink, traceHeaders } from 'trpc-otel/client';
import type { AppRouter } from '../examples/next/server/router.ts';
import { startCollector, type CollectedSpan } from '../test/helpers/collector.ts';

const root = fileURLToPath(new URL('..', import.meta.url));
const exampleDir = `${root}examples/next`;
const nextBin = `${exampleDir}/node_modules/.bin/next`;
const OTLP_SERVER = 2;
const STATUS_ERROR = 2;

if (!existsSync(`${root}dist/server/index.js`)) {
  console.error('dist/ is missing. Run `pnpm build` first.');
  process.exit(1);
}

const failures: string[] = [];
function check(ok: boolean, message: string): void {
  console.log(`${ok ? '✓' : '✗'} ${message}`);
  if (!ok) failures.push(message);
}

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

async function waitFor<T>(what: string, get: () => T | undefined, timeoutMs = 15_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = get();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

// 1. Production build.
console.log('Building examples/next for production…');
const build = spawnSync(nextBin, ['build'], {
  cwd: exampleDir,
  env: { ...process.env, NEXT_TELEMETRY_DISABLED: '1' },
  encoding: 'utf8',
});
if (build.status !== 0) {
  console.error(build.stdout, build.stderr);
  process.exit(1);
}

// 2. A local OTLP receiver, and `next start` exporting to it.
const collector = await startCollector();
const port = await freePort();
let output = '';
const server: ChildProcess = spawn(nextBin, ['start', '--port', String(port)], {
  cwd: exampleDir,
  env: {
    ...process.env,
    NODE_ENV: 'production',
    NEXT_TELEMETRY_DISABLED: '1',
    OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: collector.url,
    OTEL_BSP_SCHEDULE_DELAY: '100',
  },
});
server.stdout?.on('data', (chunk: Buffer) => (output += chunk.toString()));
server.stderr?.on('data', (chunk: Buffer) => (output += chunk.toString()));

try {
  await waitFor('next start', () => (/Ready in/.test(output) ? true : undefined), 30_000);

  // 3. The caller: a service with its own SDK, using trpc-otel/client.
  const exporter = new InMemorySpanExporter();
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
  propagation.setGlobalPropagator(new W3CTraceContextPropagator());
  trace.setGlobalTracerProvider(
    new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] }),
  );
  const tracer = trace.getTracer('verify-next');
  const client = createTRPCClient<AppRouter>({
    links: [
      otelLink(),
      httpBatchStreamLink({ url: `http://127.0.0.1:${port}/api/trpc`, headers: traceHeaders }),
    ],
  });

  // One HTTP request carrying two calls.
  await tracer.startActiveSpan('caller', async (span) => {
    await Promise.all([client.greet.query('ada'), client.slow.query()]);
    span.end();
  });
  // A streamed query.
  const started = performance.now();
  const words: string[] = [];
  for await (const word of await client.chat.query()) words.push(word);
  const streamMs = performance.now() - started;
  // A failing call.
  let failure: TRPCClientError<AppRouter> | undefined;
  try {
    await client.fail.query();
  } catch (error) {
    failure = error as TRPCClientError<AppRouter>;
  }

  const clientSpan = (name: string): ReadableSpan =>
    exporter.getFinishedSpans().find((s) => s.kind === SpanKind.CLIENT && s.name === name)!;
  const procedure = (name: string) =>
    waitFor(`server span ${name}`, () =>
      collector.spans.find(
        (s) =>
          s.kind === OTLP_SERVER && s.name === name && s.attributes['rpc.system.name'] === 'trpc',
      ),
    );
  const greet = await procedure('greet');
  const slow = await procedure('slow');
  const chat = await procedure('chat');
  const fail = await procedure('fail');
  const dbQuery = await waitFor('db.query', () =>
    collector.spans.find((s) => s.name === 'db.query'),
  );
  await new Promise((resolve) => setTimeout(resolve, 500)); // let Next's own spans arrive
  const byId = new Map(collector.spans.map((s) => [s.spanId, s] as const));
  const ancestors = (span: CollectedSpan): CollectedSpan[] => {
    const chain: CollectedSpan[] = [];
    for (let p = span.parentSpanId; p && byId.has(p); p = byId.get(p)!.parentSpanId) {
      chain.push(byId.get(p)!);
    }
    return chain;
  };

  // 4. Checks.
  const greetClient = clientSpan('greet');
  const slowClient = clientSpan('slow');
  const httpRoot = ancestors(greet).at(-1);

  console.log('\nBatch of two calls in one HTTP request:');
  check(
    greet.serviceName === 'trpc-otel-example-next',
    'spans come from the Next.js server process',
  );
  check(
    httpRoot !== undefined && httpRoot.kind === OTLP_SERVER,
    `procedure spans sit under Next's request span (${httpRoot?.name})`,
  );
  check(
    httpRoot?.parentSpanId === greetClient.spanContext().spanId,
    "Next's request span continues the caller's traceparent",
  );
  check(
    greet.traceId === greetClient.spanContext().traceId && slow.traceId === greet.traceId,
    'both procedure spans are in the caller trace',
  );
  check(
    greet.links.includes(greetClient.spanContext().spanId),
    'greet links to its own client span',
  );
  check(slow.links.includes(slowClient.spanContext().spanId), 'slow links to its own client span');
  check(dbQuery.parentSpanId === slow.spanId, 'db.query inside slow is its child');

  console.log('\nStreamed query:');
  check(words.join(' ') === 'streamed with tracing', 'the caller received all three chunks');
  check(chat.attributes['trpc.stream.outcome'] === 'completed', 'chat span ended as completed');
  check(chat.attributes['trpc.stream.chunks'] === 3, 'chat span counted 3 chunks');
  check(
    chat.durationMs >= 140,
    `chat span covers the stream (${Math.round(chat.durationMs)} ms server, ${Math.round(streamMs)} ms seen by the caller)`,
  );

  console.log('\nFailing call:');
  check(fail.statusCode === STATUS_ERROR, 'fail span has ERROR status');
  check(
    fail.attributes['rpc.status_code'] === 'INTERNAL_SERVER_ERROR',
    'fail span records rpc.status_code',
  );
  check(
    (failure?.data as { traceId?: string } | undefined)?.traceId === fail.traceId,
    'error.data.traceId matches the exported trace',
  );

  console.log('\nExported trace of the batch request:');
  const printTree = (span: CollectedSpan, depth: number): void => {
    const links = span.links.length ? `  (links: ${span.links.join(', ')})` : '';
    console.log(`${'  '.repeat(depth)}${span.name}  ${Math.round(span.durationMs)} ms${links}`);
    for (const child of collector.spans.filter((s) => s.parentSpanId === span.spanId)) {
      printTree(child, depth + 1);
    }
  };
  if (httpRoot) printTree(httpRoot, 1);
} catch (error) {
  failures.push(String(error));
  console.error(error, '\n--- next start output ---\n', output);
} finally {
  server.kill('SIGTERM');
  await collector.close();
}

console.log(failures.length ? `\n${failures.length} check(s) failed.` : '\nAll checks passed.');
process.exit(failures.length ? 1 : 0);
