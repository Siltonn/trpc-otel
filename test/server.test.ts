import { SpanKind, SpanStatusCode } from '@opentelemetry/api';
import { initTRPC, type TRPC_ERROR_CODE_KEY } from '@trpc/server';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { otelMiddleware } from '../src/server';
import {
  exporter,
  finishedSpans,
  inSpan,
  parentId,
  registerOtel,
  spanId,
  spanNamed,
  unregisterOtel,
} from './helpers/otel';
import {
  adapters,
  createClient,
  createRouter,
  serve,
  type AppRouter,
  type Harness,
} from './helpers/trpc';

beforeAll(registerOtel);
beforeEach(() => exporter.reset());

describe.each(adapters)('%s adapter', (adapter) => {
  let harness: Harness;
  let router: AppRouter;
  beforeAll(async () => {
    router = createRouter();
    harness = await serve(adapter, router);
  });
  afterAll(() => harness.close());

  it('1: query and mutation each get one SERVER span named after the path', async () => {
    const client = createClient(harness, 'httpLink');
    await expect(client.greet.query('ada')).resolves.toBe('hello ada');
    await expect(client.rename.mutate('bob')).resolves.toEqual({ name: 'bob' });

    const query = await spanNamed('greet');
    const mutation = await spanNamed('rename');
    expect(finishedSpans()).toHaveLength(2);

    for (const [span, type] of [
      [query, 'query'],
      [mutation, 'mutation'],
    ] as const) {
      expect(span.kind).toBe(SpanKind.SERVER);
      expect(span.attributes).toEqual({
        'rpc.system.name': 'trpc',
        'rpc.method': span.name,
        'trpc.procedure.type': type,
      });
      expect(span.status.code).toBe(SpanStatusCode.UNSET);
      expect(span.events).toHaveLength(0);
    }
  });

  it.each([
    ['BAD_REQUEST', false],
    ['UNAUTHORIZED', false],
    ['FORBIDDEN', false],
    ['NOT_FOUND', false],
    ['CONFLICT', false],
    ['TOO_MANY_REQUESTS', false],
    ['TIMEOUT', true],
    ['INTERNAL_SERVER_ERROR', true],
    ['NOT_IMPLEMENTED', true],
    ['BAD_GATEWAY', true],
    ['SERVICE_UNAVAILABLE', true],
    ['GATEWAY_TIMEOUT', true],
  ] as const satisfies ReadonlyArray<readonly [TRPC_ERROR_CODE_KEY, boolean]>)(
    '2: %s is recorded, counts as server error: %s',
    async (code, serverError) => {
      const client = createClient(harness, 'httpLink');
      await expect(client.fail.query(code)).rejects.toMatchObject({ data: { code } });

      const span = await spanNamed('fail');
      expect(span.attributes['rpc.status_code']).toBe(code);
      // error.type, the exception event and the ERROR status appear together or not at all.
      expect({
        errorType: span.attributes['error.type'],
        status: span.status,
        events: span.events.map((e) => e.name),
      }).toEqual(
        serverError
          ? {
              errorType: code,
              status: { code: SpanStatusCode.ERROR, message: `failed with ${code}` },
              events: ['exception'],
            }
          : { errorType: undefined, status: { code: SpanStatusCode.UNSET }, events: [] },
      );
    },
  );

  it('2: a plain Error becomes INTERNAL_SERVER_ERROR and counts as server error', async () => {
    const client = createClient(harness, 'httpLink');
    await expect(client.crash.query()).rejects.toThrow('plain error');

    const span = await spanNamed('crash');
    expect(span.attributes['rpc.status_code']).toBe('INTERNAL_SERVER_ERROR');
    expect(span.attributes['error.type']).toBe('INTERNAL_SERVER_ERROR');
    expect(span.status).toEqual({ code: SpanStatusCode.ERROR, message: 'plain error' });
  });

  it('7: a batch mixing success and failure gets one span per procedure with its own status', async () => {
    const client = createClient(harness, 'httpBatchLink');
    const results = await Promise.allSettled([
      client.greet.query('ada'),
      client.fail.query('NOT_FOUND'),
      client.fail.query('INTERNAL_SERVER_ERROR'),
    ]);
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'rejected', 'rejected']);

    await spanNamed('greet');
    const spans = finishedSpans();
    expect(spans).toHaveLength(3);
    // All three calls share one HTTP request; none of the spans is nested under another.
    const ids = new Set(spans.map(spanId));
    for (const span of spans) expect(ids.has(parentId(span) ?? '')).toBe(false);

    const greet = spans.find((s) => s.name === 'greet')!;
    const fails = spans.filter((s) => s.name === 'fail');
    const notFound = fails.find((s) => s.attributes['rpc.status_code'] === 'NOT_FOUND')!;
    const internal = fails.find(
      (s) => s.attributes['rpc.status_code'] === 'INTERNAL_SERVER_ERROR',
    )!;

    expect(greet.status.code).toBe(SpanStatusCode.UNSET);
    expect(greet.attributes['rpc.status_code']).toBeUndefined();
    expect(notFound.status.code).toBe(SpanStatusCode.UNSET);
    expect(notFound.attributes['error.type']).toBeUndefined();
    expect(internal.status.code).toBe(SpanStatusCode.ERROR);
    expect(internal.attributes['error.type']).toBe('INTERNAL_SERVER_ERROR');
  });
});

describe('isError option', () => {
  let harness: Harness;
  beforeAll(async () => {
    harness = await serve(
      'fetch',
      createRouter({ isError: (error) => error.code !== 'SERVICE_UNAVAILABLE' }),
    );
  });
  afterAll(() => harness.close());

  it('2: isError overrides the default rule in both directions', async () => {
    const client = createClient(harness, 'httpLink');
    await expect(client.fail.query('NOT_FOUND')).rejects.toBeDefined();
    await expect(client.fail.query('SERVICE_UNAVAILABLE')).rejects.toBeDefined();

    await spanNamed('fail');
    const [notFound, unavailable] = ['NOT_FOUND', 'SERVICE_UNAVAILABLE'].map((code) =>
      finishedSpans().find((s) => s.attributes['rpc.status_code'] === code)!,
    );
    expect(notFound!.status.code).toBe(SpanStatusCode.ERROR);
    expect(notFound!.attributes['error.type']).toBe('NOT_FOUND');
    expect(unavailable!.status.code).toBe(SpanStatusCode.UNSET);
    expect(unavailable!.attributes['error.type']).toBeUndefined();
  });

  it('2: an isError callback that throws falls back to the default rule', async () => {
    const h = await serve(
      'fetch',
      createRouter({
        isError: () => {
          throw new Error('bad callback');
        },
      }),
    );
    const client = createClient(h, 'httpLink');
    await expect(client.fail.query('INTERNAL_SERVER_ERROR')).rejects.toMatchObject({
      data: { code: 'INTERNAL_SERVER_ERROR' },
    });
    const span = await spanNamed('fail');
    expect(span.status.code).toBe(SpanStatusCode.ERROR);
    await h.close();
  });
});

describe('createCaller', () => {
  it('8: a direct createCaller call is parented to the caller span', async () => {
    const caller = initTRPC.create().createCallerFactory(createRouter())({});
    await inSpan('rsc.render', async () => {
      await expect(caller.greet('ada')).resolves.toBe('hello ada');
    });

    const root = await spanNamed('rsc.render');
    const procedure = await spanNamed('greet');
    expect(parentId(procedure)).toBe(spanId(root));
    expect(procedure.spanContext().traceId).toBe(root.spanContext().traceId);
  });
});

describe('without an OpenTelemetry SDK', () => {
  beforeAll(unregisterOtel);
  afterAll(registerOtel);

  it('11: requests work, nothing throws and no span is produced', async () => {
    const harness = await serve('fetch', createRouter());
    const client = createClient(harness);
    await expect(client.greet.query('ada')).resolves.toBe('hello ada');
    await expect(client.fail.query('INTERNAL_SERVER_ERROR')).rejects.toBeDefined();
    const chunks: number[] = [];
    for await (const chunk of await client.chat.query()) chunks.push(chunk);
    expect(chunks).toEqual([0, 1, 2]);

    const caller = initTRPC.create().createCallerFactory(createRouter())({});
    await expect(caller.greet('bob')).resolves.toBe('hello bob');

    expect(finishedSpans()).toHaveLength(0);
    await harness.close();
  });

  it('11: the middleware passes the result through untouched', async () => {
    const result = { ok: true as const, data: 42, marker: Symbol('middlewareMarker') };
    const out = await otelMiddleware()({
      path: 'x',
      type: 'query',
      next: async () => result,
    });
    expect(out).toBe(result);
  });
});
