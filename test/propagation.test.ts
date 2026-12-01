import type { SpanContext } from '@opentelemetry/api';
import type { ReadableSpan } from '@opentelemetry/sdk-trace';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { OtelMiddlewareOptions } from '../src/server';
import { otelContext } from '../src/server';
import { getHeader, readOtelContext } from '../src/server/context';
import {
  MAX_TRPC_TRACEPARENT_LENGTH,
  parseTraceparent,
  pickTraceparent,
} from '../src/server/remote';
import {
  exporter,
  finishedSpans,
  parentId,
  registerOtel,
  spanId,
  spanNamed,
  testTracer,
  toTraceparent,
  waitForSpan,
} from './helpers/otel';
import {
  adapters,
  createClient,
  createRouter,
  HTTP_SPAN_NAME,
  serve,
  type AdapterName,
  type Harness,
  type ServeOptions,
} from './helpers/trpc';

beforeAll(registerOtel);
beforeEach(() => exporter.reset());

const TRACE_A = '0af7651916cd43dd8448eb211c80319c';
const SPAN_A = 'b7ad6b7169203331';
const VALID = `00-${TRACE_A}-${SPAN_A}-01`;

/** Three client spans, each the root of its own trace, as three separate callers would have. */
function clientSpans(): SpanContext[] {
  return ['a', 'b', 'c'].map((name) => {
    const span = testTracer().startSpan(`client ${name}`, { root: true });
    span.end();
    return span.spanContext();
  });
}

/** Sends greet('a'), greet('b'), greet('c') as one batch, each carrying its own client span. */
async function batchOfThree(harness: Harness, callers: SpanContext[]): Promise<ReadableSpan[]> {
  const client = createClient(harness, 'httpBatchLink');
  const before = harness.requests();
  const names = ['a', 'b', 'c'];
  await Promise.all(
    names.map((name, i) =>
      client.greet.query(name, { context: { traceparent: toTraceparent(callers[i]!) } }),
    ),
  );
  expect(harness.requests() - before).toBe(1);
  await waitForSpan(() => finishedSpans().filter((s) => s.name === 'greet').length === 3);
  // Spans finish in any order; tests match them to callers by trace id or link instead.
  return finishedSpans().filter((s) => s.name === 'greet');
}

const linkedTo = (span: ReadableSpan): string[] => span.links.map((l) => l.context.spanId);

async function withHarness(
  adapter: AdapterName,
  serveOptions: ServeOptions,
  middleware: OtelMiddlewareOptions | undefined,
  run: (harness: Harness) => Promise<void>,
): Promise<void> {
  const harness = await serve(adapter, createRouter(middleware), serveOptions);
  try {
    await run(harness);
  } finally {
    await harness.close();
  }
}

describe.each(adapters)('%s adapter', (adapter) => {
  it('9: three calls from three traces in one batch, no HTTP span, each rejoin their own trace', async () => {
    await withHarness(adapter, {}, undefined, async (harness) => {
      const callers = clientSpans();
      const spans = await batchOfThree(harness, callers);
      for (const caller of callers) {
        const server = spans.find((s) => s.spanContext().traceId === caller.traceId);
        expect(server, `server span for trace ${caller.traceId}`).toBeDefined();
        expect(parentId(server!)).toBe(caller.spanId);
        expect(server!.links).toHaveLength(0);
      }
    });
  });

  it('10: same batch with an HTTP span: the HTTP span is the parent, each call links its own client span', async () => {
    await withHarness(adapter, { httpSpan: true }, undefined, async (harness) => {
      const callers = clientSpans();
      const spans = await batchOfThree(harness, callers);
      const http = await spanNamed(HTTP_SPAN_NAME);
      for (const server of spans) {
        expect(parentId(server)).toBe(spanId(http));
        expect(server.spanContext().traceId).toBe(http.spanContext().traceId);
        expect(server.links).toHaveLength(1);
      }
      expect(spans.flatMap(linkedTo).toSorted()).toEqual(callers.map((c) => c.spanId).toSorted());
    });
  });

  it.each([
    ['garbage', 'not-a-traceparent'],
    ['upper-case hex', VALID.toUpperCase()],
    ['short trace id', `00-${TRACE_A.slice(1)}-${SPAN_A}-01`],
    ['all-zero trace id', `00-${'0'.repeat(32)}-${SPAN_A}-01`],
    ['all-zero span id', `00-${TRACE_A}-${'0'.repeat(16)}-01`],
    ['version ff', `ff-${TRACE_A}-${SPAN_A}-01`],
    ['version 00 with extra field', `${VALID}-extra`],
    ['oversized header', `${VALID},`.repeat(MAX_TRPC_TRACEPARENT_LENGTH / VALID.length + 1)],
  ])('12: %s trpc-traceparent is dropped and the request still succeeds', async (_, header) => {
    await withHarness(adapter, {}, undefined, async (harness) => {
      // A valid standard traceparent is present too, to show we do not fall back to it.
      const client = createClient(harness, 'httpLink', {
        headers: { 'trpc-traceparent': header, traceparent: VALID },
      });
      await expect(client.greet.query('ada')).resolves.toBe('hello ada');
      const span = await spanNamed('greet');
      expect(parentId(span)).toBeUndefined();
      expect(span.spanContext().traceId).not.toBe(TRACE_A);
      expect(span.links).toHaveLength(0);
    });
  });

  it("13: remoteContext 'link' starts a new trace with a link to the client span", async () => {
    await withHarness(adapter, {}, { remoteContext: 'link' }, async (harness) => {
      const [caller] = clientSpans();
      const client = createClient(harness, 'httpLink');
      await client.greet.query('ada', { context: { traceparent: toTraceparent(caller!) } });
      const span = await spanNamed('greet');
      expect(parentId(span)).toBeUndefined();
      expect(span.spanContext().traceId).not.toBe(caller!.traceId);
      expect(linkedTo(span)).toEqual([caller!.spanId]);
    });
  });

  it("13: remoteContext 'ignore' does not read client trace context", async () => {
    await withHarness(adapter, {}, { remoteContext: 'ignore' }, async (harness) => {
      const [caller] = clientSpans();
      const client = createClient(harness, 'httpLink');
      await client.greet.query('ada', { context: { traceparent: toTraceparent(caller!) } });
      const span = await spanNamed('greet');
      expect(parentId(span)).toBeUndefined();
      expect(span.spanContext().traceId).not.toBe(caller!.traceId);
      expect(span.links).toHaveLength(0);
    });
  });

  it.each([
    ['link', 1],
    ['ignore', 0],
  ] as const)(
    "13: remoteContext '%s' with an HTTP span keeps the HTTP span as parent (%i links)",
    async (mode, links) => {
      await withHarness(adapter, { httpSpan: true }, { remoteContext: mode }, async (harness) => {
        const [caller] = clientSpans();
        const client = createClient(harness, 'httpLink');
        await client.greet.query('ada', { context: { traceparent: toTraceparent(caller!) } });
        const span = await spanNamed('greet');
        const http = await spanNamed(HTTP_SPAN_NAME);
        expect(parentId(span)).toBe(spanId(http));
        expect(span.links).toHaveLength(links);
      });
    },
  );

  it('without trpc-traceparent, the standard traceparent is extracted by the global propagator', async () => {
    await withHarness(adapter, {}, undefined, async (harness) => {
      const client = createClient(harness, 'httpLink', { headers: { traceparent: VALID } });
      await client.greet.query('ada');
      const span = await spanNamed('greet');
      expect(span.spanContext().traceId).toBe(TRACE_A);
      expect(parentId(span)).toBe(SPAN_A);
    });
  });

  it('without otelContext() in createContext, client trace context is not read', async () => {
    await withHarness(adapter, { otelContext: false }, undefined, async (harness) => {
      const client = createClient(harness, 'httpLink', { headers: { traceparent: VALID } });
      await expect(client.greet.query('ada')).resolves.toBe('hello ada');
      const span = await spanNamed('greet');
      expect(parentId(span)).toBeUndefined();
    });
  });

  it('a streamed response registers its end with waitUntil', async () => {
    const registered: Promise<unknown>[] = [];
    await withHarness(
      adapter,
      { waitUntil: (p) => registered.push(p) },
      undefined,
      async (harness) => {
        const client = createClient(harness, 'httpBatchStreamLink');
        const stream = await client.chat.query();
        // The handler has returned and the stream is still running: the promise is pending.
        expect(registered).toHaveLength(1);
        const settledBeforeDrain = await Promise.race([
          registered[0]!.then(() => true),
          Promise.resolve(false),
        ]);
        expect(settledBeforeDrain).toBe(false);
        for await (const _ of stream) {
          // drain
        }
        await registered[0];
        // By the time it settles, the procedure span has ended with the stream's outcome.
        const span = finishedSpans().find((s) => s.name === 'chat');
        expect(span?.attributes['trpc.stream.outcome']).toBe('completed');
      },
    );
  });
});

describe('trpc-traceparent parsing', () => {
  it('12: parses a valid entry and keeps the client sampling flag as-is', () => {
    expect(parseTraceparent(VALID)).toEqual({
      traceId: TRACE_A,
      spanId: SPAN_A,
      traceFlags: 1,
      isRemote: true,
    });
    expect(parseTraceparent(`00-${TRACE_A}-${SPAN_A}-00`)?.traceFlags).toBe(0);
  });

  it('12: accepts a future version with extra fields', () => {
    expect(parseTraceparent(`01-${TRACE_A}-${SPAN_A}-01-future`)?.spanId).toBe(SPAN_A);
  });

  it('12: picks the entry at batchIndex without needing the batch size', () => {
    const other = `00-${'1'.repeat(32)}-${'2'.repeat(16)}-01`;
    const header = `${other}, ${VALID} ,${other}`;
    expect(pickTraceparent(header, 1)?.spanId).toBe(SPAN_A);
    expect(pickTraceparent(header, 3)).toBeUndefined();
    expect(pickTraceparent(`${VALID},,${VALID}`, 1)).toBeUndefined();
    expect(pickTraceparent(header, -1)).toBeUndefined();
  });

  it('12: drops a header longer than 8KB without parsing it', () => {
    const header = VALID + ' '.repeat(MAX_TRPC_TRACEPARENT_LENGTH);
    expect(pickTraceparent(header, 0)).toBeUndefined();
  });
});

const waitUntil = (): void => {};

describe('otelContext', () => {
  it('stores headers and waitUntil under a symbol key that survives object spread', () => {
    const headers = new Headers({ 'Trpc-Traceparent': VALID });
    const ctx = { user: 'ada', ...otelContext({ headers, waitUntil }) };
    expect(Object.keys(ctx)).toEqual(['user']);
    // tRPC merges middleware context overrides with `{ ...opts.ctx, ...nextOpts.ctx }`.
    const overrides: Record<string, unknown> = { extra: true };
    const merged = { ...ctx, ...overrides };
    expect(readOtelContext(merged)).toEqual({ headers, waitUntil });
    expect(readOtelContext({})).toBeUndefined();
    expect(readOtelContext(undefined)).toBeUndefined();
  });

  it('reads Fetch Headers and Node.js header records case-insensitively', () => {
    expect(getHeader(new Headers({ 'Trpc-Traceparent': VALID }), 'trpc-traceparent')).toBe(VALID);
    expect(getHeader({ 'trpc-traceparent': VALID }, 'trpc-traceparent')).toBe(VALID);
    expect(getHeader({ 'Trpc-Traceparent': VALID }, 'trpc-traceparent')).toBe(VALID);
    expect(getHeader({ 'trpc-traceparent': ['a', 'b'] }, 'trpc-traceparent')).toBe('a,b');
    expect(getHeader({}, 'trpc-traceparent')).toBeUndefined();
  });
});
