import { SpanKind, SpanStatusCode } from '@opentelemetry/api';
import { createTRPCClient, httpBatchLink, type Operation, type TRPCLink } from '@trpc/client';
import { observable } from '@trpc/server/observable';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { otelLink, traceHeaders } from '../src/client';
import {
  clientSpanNamed,
  durationMs,
  exporter,
  finishedSpans,
  inSpan,
  parentId,
  registerOtel,
  serverSpanNamed,
  sleep,
  spanId,
  unregisterOtel,
} from './helpers/otel';
import {
  adapters,
  CHUNK_MS,
  createClient,
  createRouter,
  serve,
  type AppRouter,
  type Harness,
} from './helpers/trpc';

beforeAll(registerOtel);
beforeEach(() => exporter.reset());

/** Wraps fetch to record the headers of every outgoing request. */
function recordingFetch(inner: typeof fetch): { fetch: typeof fetch; sent: Headers[] } {
  const sent: Headers[] = [];
  return {
    sent,
    fetch: (input, init) => {
      sent.push(new Headers(init?.headers));
      return inner(input, init);
    },
  };
}

describe.each(adapters)('%s adapter', (adapter) => {
  let harness: Harness;
  beforeAll(async () => {
    harness = await serve(adapter, createRouter());
  });
  afterAll(() => harness.close());

  it('15: traceHeaders merges with headers the user already sends', async () => {
    const recorder = recordingFetch(harness.fetch);
    const client = createClient(harness, 'httpBatchLink', {
      otel: true,
      fetch: recorder.fetch,
      headers: { authorization: 'Bearer token', 'x-tenant': 'acme' },
    });
    await inSpan('caller', () => client.greet.query('ada'));

    const [sent] = recorder.sent;
    const clientSpan = await clientSpanNamed('greet');
    const { traceId } = clientSpan.spanContext();
    expect(sent?.get('authorization')).toBe('Bearer token');
    expect(sent?.get('x-tenant')).toBe('acme');
    expect(sent?.get('traceparent')).toBe(`00-${traceId}-${spanId(clientSpan)}-01`);
    expect(sent?.get('trpc-traceparent')).toBe(sent?.get('traceparent'));
  });

  it('a call gets a CLIENT span under the caller, and the server span continues it', async () => {
    const client = createClient(harness, 'httpLink', { otel: true });
    await inSpan('caller', () => client.greet.query('ada'));

    const caller = finishedSpans().find((s) => s.name === 'caller')!;
    const clientSpan = await clientSpanNamed('greet');
    const serverSpan = await serverSpanNamed('greet');
    expect(clientSpan.kind).toBe(SpanKind.CLIENT);
    expect(clientSpan.attributes).toEqual({
      'rpc.system.name': 'trpc',
      'rpc.method': 'greet',
      'trpc.procedure.type': 'query',
    });
    expect(parentId(clientSpan)).toBe(spanId(caller));
    expect(parentId(serverSpan)).toBe(spanId(clientSpan));
    expect(clientSpan.status.code).toBe(SpanStatusCode.UNSET);
  });

  it('every failure is an error on the client, whatever the server rule says', async () => {
    const client = createClient(harness, 'httpLink', { otel: true });
    await expect(client.fail.query('NOT_FOUND')).rejects.toBeDefined();

    const clientSpan = await clientSpanNamed('fail');
    const serverSpan = await serverSpanNamed('fail');
    expect(clientSpan.attributes['rpc.status_code']).toBe('NOT_FOUND');
    expect(clientSpan.attributes['error.type']).toBe('NOT_FOUND');
    expect(clientSpan.status).toEqual({
      code: SpanStatusCode.ERROR,
      message: 'failed with NOT_FOUND',
    });
    expect(clientSpan.events.map((e) => e.name)).toEqual(['exception']);
    // NOT_FOUND is a client error, so the server span stays UNSET.
    expect(serverSpan.status.code).toBe(SpanStatusCode.UNSET);
  });

  it('the client span of a streamed query stays open until the stream ends', async () => {
    const client = createClient(harness, 'httpBatchStreamLink', { otel: true });
    const started = performance.now();
    const chunks: number[] = [];
    for await (const chunk of await client.chat.query()) chunks.push(chunk);
    const elapsed = performance.now() - started;
    expect(chunks).toEqual([0, 1, 2]);

    const clientSpan = await clientSpanNamed('chat');
    const serverSpan = await serverSpanNamed('chat');
    expect(durationMs(clientSpan)).toBeGreaterThanOrEqual(3 * CHUNK_MS - 5);
    expect(Math.abs(durationMs(clientSpan) - elapsed)).toBeLessThan(50);
    expect(durationMs(clientSpan)).toBeGreaterThanOrEqual(durationMs(serverSpan) - 5);
    expect(clientSpan.attributes['trpc.stream.outcome']).toBe('completed');
    expect(clientSpan.attributes['trpc.stream.chunks']).toBe(3);
    expect(parentId(serverSpan)).toBe(spanId(clientSpan));
  });

  it('an error in the middle of a streamed query marks the client span ERROR', async () => {
    const client = createClient(harness, 'httpBatchStreamLink', { otel: true });
    await expect(async () => {
      for await (const _ of await client.chatFail.query()) {
        // drain
      }
    }).rejects.toThrow('upstream died mid-stream');

    const clientSpan = await clientSpanNamed('chatFail');
    expect(clientSpan.status.code).toBe(SpanStatusCode.ERROR);
    expect(clientSpan.attributes['trpc.stream.outcome']).toBe('error');
    expect(clientSpan.attributes['trpc.stream.chunks']).toBe(1);
  });

  it('breaking out of a streamed query ends the client span as cancelled', async () => {
    const client = createClient(harness, 'httpBatchStreamLink', { otel: true });
    for await (const chunk of await client.chat.query()) {
      if (chunk === 0) break;
    }
    const clientSpan = await clientSpanNamed('chat');
    expect(clientSpan.attributes['trpc.stream.outcome']).toBe('cancelled');
    expect(clientSpan.attributes['trpc.stream.chunks']).toBe(1);
    expect(clientSpan.status.code).toBe(SpanStatusCode.UNSET);
  });
});

/** A terminating link that emits `count` values every 10ms, then completes. */
const ticking =
  (count: number): TRPCLink<AppRouter> =>
  () =>
  () =>
    observable((observer) => {
      let i = 0;
      const timer = setInterval(() => {
        observer.next({ result: { type: 'data', data: i++ } });
        if (i === count) {
          clearInterval(timer);
          observer.complete();
        }
      }, 10);
      return () => clearInterval(timer);
    });

describe('otelLink with subscriptions', () => {
  it('counts data events and ends as completed', async () => {
    const client = createTRPCClient<AppRouter>({ links: [otelLink(), ticking(3)] });
    await new Promise<void>((resolve, reject) => {
      client.ticks.subscribe(undefined, { onComplete: resolve, onError: reject });
    });
    const span = await clientSpanNamed('ticks');
    expect(span.attributes['trpc.procedure.type']).toBe('subscription');
    expect(span.attributes['trpc.stream.chunks']).toBe(3);
    expect(span.attributes['trpc.stream.outcome']).toBe('completed');
  });

  it('unsubscribing ends the span as cancelled', async () => {
    const client = createTRPCClient<AppRouter>({ links: [otelLink(), ticking(100)] });
    const subscription = client.ticks.subscribe(undefined, { onData: () => {} });
    await sleep(35);
    subscription.unsubscribe();
    const span = await clientSpanNamed('ticks');
    expect(span.attributes['trpc.stream.outcome']).toBe('cancelled');
    expect(span.attributes['trpc.stream.chunks']).toBeGreaterThanOrEqual(2);
  });
});

describe('traceHeaders', () => {
  it('returns {} when no operation has a span', () => {
    const op: Operation = {
      id: 1,
      type: 'query',
      input: undefined,
      path: 'greeting',
      context: {},
      signal: undefined,
    };
    expect(traceHeaders({ op })).toEqual({});
    expect(traceHeaders({ opList: [op, op] })).toEqual({});
  });

  it('writes one entry per operation, empty for operations without a span', async () => {
    const harness = await serve('fetch', createRouter());
    const recorder = recordingFetch(harness.fetch);
    const plain = createClient(harness, 'httpBatchLink', { fetch: recorder.fetch });
    const traced = createTRPCClient<AppRouter>({
      links: [
        otelLink(),
        httpBatchLink({
          url: harness.url,
          fetch: recorder.fetch,
          headers: traceHeaders,
        }),
      ],
    });
    await Promise.all([traced.greet.query('a'), traced.greet.query('b')]);
    await plain.greet.query('c');

    const [batch, untraced] = recorder.sent;
    const entries = batch?.get('trpc-traceparent')?.split(',');
    expect(entries).toHaveLength(2);
    expect(entries?.every((e) => /^00-[\da-f]{32}-[\da-f]{16}-01$/.test(e))).toBe(true);
    expect(untraced?.get('trpc-traceparent')).toBeNull();
    await harness.close();
  });
});

describe('client without an OpenTelemetry SDK', () => {
  beforeAll(unregisterOtel);
  afterAll(registerOtel);

  it('requests work, no headers are added and no span is produced', async () => {
    const harness = await serve('fetch', createRouter());
    const recorder = recordingFetch(harness.fetch);
    const client = createClient(harness, 'httpBatchStreamLink', {
      otel: true,
      fetch: recorder.fetch,
    });
    await expect(client.greet.query('ada')).resolves.toBe('hello ada');
    const chunks: number[] = [];
    for await (const chunk of await client.chat.query()) chunks.push(chunk);
    expect(chunks).toEqual([0, 1, 2]);

    for (const headers of recorder.sent) {
      expect(headers.get('traceparent')).toBeNull();
      expect(headers.get('trpc-traceparent')).toBeNull();
    }
    expect(finishedSpans()).toHaveLength(0);
    await harness.close();
  });
});
