import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { createTRPCClient, httpBatchStreamLink } from '@trpc/client';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { startCollector, type CollectedSpan, type Collector } from '../helpers/collector';
import type { WorkerRouter } from './worker';

const CHUNK_MS = 100;
const here = fileURLToPath(new URL('.', import.meta.url));

let collector: Collector;
let wrangler: ChildProcess;
let baseUrl: string;
let output = '';

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

async function waitFor<T>(what: string, check: () => T | undefined, timeoutMs: number): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = check();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}\n${output}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

beforeAll(async () => {
  collector = await startCollector();
  const port = await freePort();
  baseUrl = `http://127.0.0.1:${port}`;
  wrangler = spawn(
    fileURLToPath(new URL('../../node_modules/.bin/wrangler', import.meta.url)),
    [
      'dev',
      '--config',
      'wrangler.toml',
      '--ip',
      '127.0.0.1',
      '--port',
      String(port),
      '--var',
      `OTLP_URL:${collector.url}`,
      '--show-interactive-dev-session=false',
    ],
    { cwd: here, env: { ...process.env, WRANGLER_SEND_METRICS: 'false', NO_COLOR: '1' } },
  );
  wrangler.stdout?.on('data', (chunk: Buffer) => (output += chunk.toString()));
  wrangler.stderr?.on('data', (chunk: Buffer) => (output += chunk.toString()));
  let exited = false;
  wrangler.on('exit', () => (exited = true));
  await waitFor(
    'wrangler dev to be ready',
    () => {
      if (exited || /\[ERROR\]/.test(output)) throw new Error(`wrangler dev failed\n${output}`);
      return /Ready on/.test(output) ? true : undefined;
    },
    60_000,
  );
}, 90_000);

afterAll(async () => {
  wrangler?.kill('SIGTERM');
  await collector?.close();
});

beforeEach(() => {
  collector.spans.length = 0;
});

const client = (query = '') =>
  createTRPCClient<WorkerRouter>({
    links: [httpBatchStreamLink({ url: `${baseUrl}/trpc${query}` })],
  });

const spanNamed = (name: string): Promise<CollectedSpan> =>
  waitFor(`span ${name}`, () => collector.spans.find((s) => s.name === name), 10_000);

describe('Cloudflare Workers local runtime', () => {
  it('a plain query is traced with its downstream span', async () => {
    await expect(client().plain.query()).resolves.toBe('ok');
    const procedure = await spanNamed('plain');
    const child = await spanNamed('db.query');
    expect(procedure.attributes['rpc.system.name']).toBe('trpc');
    expect(child.parentSpanId).toBe(procedure.spanId);
  });

  it('14: streamed query with waitUntil keeps the span for the whole stream and keeps child spans', async () => {
    const chunks: number[] = [];
    for await (const chunk of await client().chat.query()) chunks.push(chunk);
    expect(chunks).toEqual([0, 1, 2]);

    const procedure = await spanNamed('chat');
    expect(procedure.attributes['trpc.stream.outcome']).toBe('completed');
    expect(procedure.attributes['trpc.stream.chunks']).toBe(3);
    expect(procedure.durationMs).toBeGreaterThanOrEqual(3 * CHUNK_MS - 10);
    expect(procedure.durationMs).toBeLessThan(3 * CHUNK_MS + 150);

    const children = await waitFor(
      'three chunk spans',
      () => {
        const found = collector.spans.filter((s) => s.name.startsWith('llm.chunk.'));
        return found.length === 3 ? found : undefined;
      },
      10_000,
    );
    for (const child of children) {
      expect(child.parentSpanId).toBe(procedure.spanId);
      expect(child.durationMs).toBeGreaterThanOrEqual(CHUNK_MS - 10);
    }
  });

  it('without waitUntil the SDK cuts the procedure span short (why waitUntil is needed)', async () => {
    for await (const _ of await client('?nowait').chat.query()) {
      // drain
    }
    const procedure = await spanNamed('chat');
    expect(procedure.durationMs).toBeLessThan(CHUNK_MS);
    expect(procedure.attributes['trpc.stream.outcome']).toBeUndefined();
  });
});
