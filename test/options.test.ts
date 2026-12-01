import { initTRPC, TRPCError } from '@trpc/server';
import { fetchRequestHandler } from '@trpc/server/adapters/fetch';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { otelMiddleware, withTraceId } from '../src/server';
import { MAX_INPUT_BYTES, truncateUtf8 } from '../src/server/input';
import { exporter, registerOtel, serverSpanNamed, spanNamed, unregisterOtel } from './helpers/otel';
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

async function withHarness(
  adapter: AdapterName,
  router: ReturnType<typeof createRouter>,
  serveOptions: ServeOptions,
  run: (harness: Harness) => Promise<void>,
): Promise<void> {
  const harness = await serve(adapter, router, serveOptions);
  try {
    await run(harness);
  } finally {
    await harness.close();
  }
}

/** Calls `fn` and returns the TRPCClientError it rejects with. */
async function rejection(fn: () => Promise<unknown>): Promise<{ data?: Record<string, unknown> }> {
  try {
    await fn();
  } catch (error) {
    return error as { data?: Record<string, unknown> };
  }
  throw new Error('expected the call to fail');
}

describe.each(adapters)('%s adapter', (adapter) => {
  it('16: an attributes callback that throws does not affect the request', async () => {
    const router = createRouter({
      attributes: () => {
        throw new Error('bad callback');
      },
    });
    await withHarness(adapter, router, {}, async (harness) => {
      const client = createClient(harness, 'httpLink');
      await expect(client.greet.query('ada')).resolves.toBe('hello ada');
      const span = await serverSpanNamed('greet');
      expect(span.attributes['rpc.method']).toBe('greet');
    });
  });

  it('16: the attributes callback gets path, type, meta and ctx, and its attributes land on the span', async () => {
    const seen: unknown[] = [];
    const router = createRouter({
      attributes: (info) => {
        seen.push(info);
        return info.meta?.feature ? { 'app.feature': info.meta.feature } : {};
      },
    });
    await withHarness(adapter, router, {}, async (harness) => {
      const client = createClient(harness, 'httpLink');
      await client.search.query({ query: 'otel', limit: 5 });
      const span = await serverSpanNamed('search');
      expect(span.attributes['app.feature']).toBe('search');
      expect(seen).toEqual([
        expect.objectContaining({ path: 'search', type: 'query', meta: { feature: 'search' } }),
      ]);
    });
  });

  it("input 'keys' records only the top-level field names", async () => {
    await withHarness(adapter, createRouter({ input: 'keys' }), {}, async (harness) => {
      const client = createClient(harness, 'httpLink');
      await client.search.query({ query: 'secret', limit: 5 });
      const span = await serverSpanNamed('search');
      expect(span.attributes['trpc.input.keys']).toEqual(['query', 'limit']);
      expect(span.attributes['trpc.input']).toBeUndefined();
      expect(JSON.stringify(span.attributes)).not.toContain('secret');
    });
  });

  it('input as a function records what it returns, as JSON', async () => {
    const router = createRouter({
      input: (input) => ({ limit: (input as { limit: number }).limit }),
    });
    await withHarness(adapter, router, {}, async (harness) => {
      const client = createClient(harness, 'httpLink');
      await client.search.query({ query: 'secret', limit: 5 });
      const span = await serverSpanNamed('search');
      expect(span.attributes['trpc.input']).toBe('{"limit":5}');
    });
  });

  it('input capture is off by default and an input function that throws is ignored', async () => {
    const throwing = createRouter({
      input: () => {
        throw new Error('bad input callback');
      },
    });
    await withHarness(adapter, throwing, {}, async (harness) => {
      const client = createClient(harness, 'httpLink');
      await expect(client.search.query({ query: 'q', limit: 1 })).resolves.toEqual(['q result']);
      const span = await serverSpanNamed('search');
      expect(span.attributes['trpc.input']).toBeUndefined();
    });
    exporter.reset();
    await withHarness(adapter, createRouter(), {}, async (harness) => {
      await createClient(harness, 'httpLink').search.query({ query: 'q', limit: 1 });
      const span = await serverSpanNamed('search');
      expect(Object.keys(span.attributes).filter((k) => k.startsWith('trpc.input'))).toEqual([]);
    });
  });

  it('withTraceId puts the trace id of the failed call into error.data.traceId', async () => {
    await withHarness(adapter, createRouter(), {}, async (harness) => {
      const client = createClient(harness, 'httpLink');
      const error = await rejection(() => client.fail.query('NOT_FOUND'));
      const span = await serverSpanNamed('fail');
      expect(error.data?.['traceId']).toBe(span.spanContext().traceId);
      expect(error.data?.['code']).toBe('NOT_FOUND');
    });
  });

  it('withTraceId works for an error thrown in the middle of a stream', async () => {
    await withHarness(adapter, createRouter(), {}, async (harness) => {
      const client = createClient(harness, 'httpBatchStreamLink');
      const error = await rejection(async () => {
        for await (const _ of await client.chatFail.query()) {
          // drain
        }
      });
      const span = await serverSpanNamed('chatFail');
      expect(error.data?.['traceId']).toBe(span.spanContext().traceId);
    });
  });

  it('withTraceId falls back to the active span when no procedure ran', async () => {
    await withHarness(adapter, createRouter(), { httpSpan: true }, async (harness) => {
      const res = await harness.fetch(`${harness.url}/doesNotExist`);
      const body = (await res.json()) as { error: { data: { code: string; traceId?: string } } };
      const http = await spanNamed(HTTP_SPAN_NAME);
      expect(body.error.data.code).toBe('NOT_FOUND');
      expect(body.error.data.traceId).toBe(http.spanContext().traceId);
    });
  });

  it('withTraceId adds nothing when there is no span at all', async () => {
    await withHarness(adapter, createRouter(), {}, async (harness) => {
      const res = await harness.fetch(`${harness.url}/doesNotExist`);
      const body = (await res.json()) as { error: { data: Record<string, unknown> } };
      expect(body.error.data['traceId']).toBeUndefined();
    });
  });
});

describe('withTraceId with a custom formatter', () => {
  it('keeps what the custom formatter returns and adds the trace id', async () => {
    const t = initTRPC.create({
      errorFormatter: withTraceId(({ shape, error }) => ({
        ...shape,
        data: { ...shape.data, reason: error.message.toUpperCase() },
      })),
    });
    const router = t.router({
      boom: t.procedure.use(otelMiddleware()).query(() => {
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'nope' });
      }),
    });
    const res = await fetchRequestHandler({
      endpoint: '/trpc',
      req: new Request('http://test/trpc/boom'),
      router,
    });
    const body = (await res.json()) as { error: { data: Record<string, unknown> } };
    const span = await serverSpanNamed('boom');
    expect(body.error.data['reason']).toBe('NOPE');
    expect(body.error.data['code']).toBe('BAD_REQUEST');
    expect(body.error.data['traceId']).toBe(span.spanContext().traceId);
  });
});

describe('input truncation', () => {
  it('cuts at 2 KB of UTF-8 without splitting a character', () => {
    expect(truncateUtf8('short', MAX_INPUT_BYTES)).toBe('short');
    const ascii = 'a'.repeat(5000);
    expect(new TextEncoder().encode(truncateUtf8(ascii, MAX_INPUT_BYTES))).toHaveLength(2048);
    const wide = '中'.repeat(1000); // 3 bytes each
    const cut = truncateUtf8(wide, MAX_INPUT_BYTES);
    expect(new TextEncoder().encode(cut).length).toBeLessThanOrEqual(2048);
    expect(cut).toBe('中'.repeat(682));
  });
});

describe('options without an OpenTelemetry SDK', () => {
  beforeAll(unregisterOtel);
  afterAll(registerOtel);

  it('callbacks are not called when the span is not recording', async () => {
    let calls = 0;
    const router = createRouter({
      attributes: () => {
        calls++;
        return {};
      },
      input: () => {
        calls++;
        return 'x';
      },
    });
    const harness = await serve('fetch', router);
    await expect(createClient(harness, 'httpLink').greet.query('ada')).resolves.toBe('hello ada');
    expect(calls).toBe(0);
    await harness.close();
  });
});
