import { SpanStatusCode } from '@opentelemetry/api';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  durationMs,
  exporter,
  finishedSpans,
  parentId,
  registerOtel,
  sleep,
  spanId,
  spanNamed,
} from './helpers/otel';
import {
  adapters,
  CHUNK_MS,
  createClient,
  createRouter,
  serve,
  type Harness,
} from './helpers/trpc';

beforeAll(registerOtel);
beforeEach(() => exporter.reset());

describe.each(adapters)('%s adapter', (adapter) => {
  let harness: Harness;
  beforeAll(async () => {
    harness = await serve(adapter, createRouter());
  });
  afterAll(() => harness.close());

  it('3: streamed query span covers the whole stream', async () => {
    const client = createClient(harness, 'httpBatchStreamLink');
    const started = performance.now();
    const chunks: number[] = [];
    for await (const chunk of await client.chat.query()) chunks.push(chunk);
    const elapsed = performance.now() - started;
    expect(chunks).toEqual([0, 1, 2]);

    const span = await spanNamed('chat');
    expect(durationMs(span)).toBeGreaterThanOrEqual(3 * CHUNK_MS - 5);
    expect(Math.abs(durationMs(span) - elapsed)).toBeLessThan(50);
    expect(span.attributes['trpc.stream.chunks']).toBe(3);
    expect(span.attributes['trpc.stream.outcome']).toBe('completed');
    expect(span.attributes['trpc.stream.first_chunk_ms']).toBeGreaterThanOrEqual(CHUNK_MS - 5);
    expect(span.status.code).toBe(SpanStatusCode.UNSET);
  });

  it('4: an error thrown mid-stream marks the span ERROR with an exception', async () => {
    const client = createClient(harness, 'httpBatchStreamLink');
    const chunks: number[] = [];
    await expect(async () => {
      for await (const chunk of await client.chatFail.query()) chunks.push(chunk);
    }).rejects.toThrow('upstream died mid-stream');
    expect(chunks).toEqual([0]);

    const span = await spanNamed('chatFail');
    expect(span.status).toEqual({
      code: SpanStatusCode.ERROR,
      message: 'upstream died mid-stream',
    });
    expect(span.events.map((e) => e.name)).toEqual(['exception']);
    expect(span.attributes['rpc.status_code']).toBe('INTERNAL_SERVER_ERROR');
    expect(span.attributes['error.type']).toBe('INTERNAL_SERVER_ERROR');
    expect(span.attributes['trpc.stream.outcome']).toBe('error');
    expect(span.attributes['trpc.stream.chunks']).toBe(1);
  });

  it('5: a client disconnecting from an SSE subscription ends the span as cancelled', async () => {
    const abort = new AbortController();
    const res = await harness.fetch(`${harness.url}/ticks`, {
      headers: { accept: 'text/event-stream' },
      signal: abort.signal,
    });
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    const reading = res.body!.pipeTo(new WritableStream()).catch(() => {});
    await sleep(CHUNK_MS * 3 + CHUNK_MS / 2);
    abort.abort();
    await reading;

    const span = await spanNamed('ticks');
    expect(span.attributes['trpc.procedure.type']).toBe('subscription');
    expect(span.attributes['trpc.stream.outcome']).toBe('cancelled');
    expect(span.attributes['trpc.stream.chunks']).toBeGreaterThanOrEqual(2);
    expect(span.status.code).toBe(SpanStatusCode.UNSET);
  });

  it('6: spans created inside the generator are children of the procedure span', async () => {
    const client = createClient(harness, 'httpBatchStreamLink');
    for await (const _ of await client.chat.query()) {
      // drain
    }
    const procedure = await spanNamed('chat');
    const children = finishedSpans().filter((s) => s.name.startsWith('llm.chunk.'));
    expect(children.map((s) => s.name).toSorted()).toEqual([
      'llm.chunk.0',
      'llm.chunk.1',
      'llm.chunk.2',
    ]);
    for (const child of children) {
      expect(parentId(child)).toBe(spanId(procedure));
      expect(child.spanContext().traceId).toBe(procedure.spanContext().traceId);
    }
  });
});
