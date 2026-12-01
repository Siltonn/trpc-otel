<p align="center">
  <img src="docs/images/fig-hero.svg" alt="trpc-otel: OpenTelemetry tracing for tRPC v11. One span per procedure, streams covered end to end, every call in a batch on its own trace." width="100%">
</p>

[![CI](https://github.com/Siltonn/trpc-otel/actions/workflows/ci.yml/badge.svg)](https://github.com/Siltonn/trpc-otel/actions/workflows/ci.yml)
![tRPC v11](https://img.shields.io/badge/tRPC-v11-398CCB)
![MIT license](https://img.shields.io/badge/license-MIT-blue)

## Quick start

```bash
npm install trpc-otel @opentelemetry/api
```

```ts
import { initTRPC } from '@trpc/server';
// There is no root entry point: import from 'trpc-otel/server' or 'trpc-otel/client'.
import { otelMiddleware } from 'trpc-otel/server';

const t = initTRPC.create();

export const router = t.router;
// The first .use(), so its span covers your other middlewares.
export const publicProcedure = t.procedure.use(otelMiddleware());
```

That is the whole basic setup. Spans appear once your app registers an OpenTelemetry SDK ([step 1](#1-register-an-opentelemetry-sdk)); without one, trpc-otel does nothing and throws nothing.

Requires `@trpc/server` 11.10 or later and Node.js 22.12 or later. Also runs on Bun, Deno, Cloudflare Workers and in browsers. The package is ESM only; CommonJS code on Node.js 22.12+ can still `require()` it.

## How it fits

<p align="center">
  <img src="docs/images/fig-architecture.svg" alt="Caller (otelLink and traceHeaders, optional), tRPC server (otelMiddleware and otelContext), OpenTelemetry API, your SDK, backend. Only the caller and server parts are trpc-otel." width="100%">
</p>

- **`otelMiddleware()`** is the core: one SERVER span per procedure call, named after its path.
- **`otelContext()`** is one extra line in `createContext`. It lets the middleware read the request headers, which batches and serverless platforms need.
- **`otelLink()` and `traceHeaders`** are for callers that report their own spans, typically one service calling another.
- The only runtime import is `@opentelemetry/api`. Which backend the spans go to is up to the SDK you register.

## What it gets right

### Streams are traced end to end

<p align="center">
  <img src="docs/images/fig-streaming.svg" alt="A typical middleware ends a streamed procedure's span when next() returns, leaving its chunk spans without a parent. trpc-otel keeps the span open for the whole stream, with the chunk spans as children." width="100%">
</p>

When a procedure returns an async generator, tRPC's `next()` returns before the first chunk is produced. A middleware that ends its span there records 5 ms for a 300 ms stream, never sees errors thrown mid-stream, and leaves the spans created inside the generator without a parent. trpc-otel keeps the span open until the stream completes, fails or the client disconnects. It records how the stream ended and how many chunks it sent.

### Every call in a batch keeps its own trace

<p align="center">
  <img src="docs/images/fig-batch.svg" alt="Three callers in three traces send calls through one HTTP request; trpc-traceparent carries one entry per call, and each call comes out on the server in its own trace." width="100%">
</p>

`httpBatchLink` merges calls from different callers into one HTTP request, but the standard `traceparent` header can only describe one of them. `traceHeaders` adds a `trpc-traceparent` header with one entry per call, and the middleware picks the entry at its `batchIndex`. Needs [`otelContext`](#3-pass-the-request-in-otelcontext) on the server and [the client entry](#4-optional-the-client-side) on the caller.

### Errors that match your alerts

|                                               | Server errors                                                                                                  | Caller errors                                                                    |
| --------------------------------------------- | -------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| Codes                                         | `INTERNAL_SERVER_ERROR`, `NOT_IMPLEMENTED`, `BAD_GATEWAY`, `SERVICE_UNAVAILABLE`, `GATEWAY_TIMEOUT`, `TIMEOUT` | `BAD_REQUEST`, `UNAUTHORIZED`, `FORBIDDEN`, `NOT_FOUND`, `CONFLICT` and the rest |
| `rpc.status_code`                             | yes                                                                                                            | yes                                                                              |
| `ERROR` status, `error.type`, exception event | yes                                                                                                            | no                                                                               |

A user asking for something that does not exist is not your outage. Only server errors mark the span as failed, so error rates and alerts stay meaningful. Change the rule with the [`isError`](#reference) option. On the client side every failure counts as an error.

## Setup

### 1. Register an OpenTelemetry SDK

trpc-otel only talks to the OpenTelemetry API. Your app registers the SDK that sends spans to Jaeger, Grafana Tempo, Honeycomb, Sentry, PostHog or any other OTLP backend.

- **Node.js:** follow the [OpenTelemetry JavaScript getting started guide](https://opentelemetry.io/docs/languages/js/getting-started/nodejs/), with HTTP instrumentation, so procedure spans sit under the request span.
- **Next.js:** register the SDK in [`instrumentation.ts`](https://nextjs.org/docs/app/guides/open-telemetry). See [`examples/next`](examples/next).
- **Cloudflare Workers:** see [Platform notes](#platform-notes).
- **Backend recipes:** [Sentry](docs/recipes/sentry.md) and [PostHog](docs/recipes/posthog.md), each checked against real trpc-otel traces.

> [!IMPORTANT]
> **ES module apps:** HTTP and Express instrumentation only patch ES modules after `register('@opentelemetry/instrumentation/hook.mjs', import.meta.url)` has run, in a file preloaded with `node --import ./instrumentation.ts server.ts`. Without the hook they silently create no spans. [`examples/express/instrumentation.ts`](examples/express/instrumentation.ts) shows the setup.

> [!IMPORTANT]
> **Use one `@opentelemetry/api` version, matching your SDK.** If the SDK registers through an older API copy than the one trpc-otel loads, trpc-otel cannot see it and records nothing. OpenTelemetry JS SDK 3.x (`@opentelemetry/sdk-trace`, `@opentelemetry/sdk-node` 0.300+) uses api `1.10.x`; SDK 2.x (`sdk-trace-base`, `sdk-trace-node`, `sdk-node` 0.2xx) uses api `1.9.x`. New projects: 3.x with api `1.10`.

To look at traces locally, run Jaeger and point the SDK's OTLP exporter at it:

```bash
docker run --rm -p 16686:16686 -p 4318:4318 jaegertracing/jaeger:latest
export OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=http://localhost:4318/v1/traces
```

Then open http://localhost:16686.

### 2. Add the middleware

Done in the [quick start](#quick-start). To put your own data on the span, such as the user id from your auth middleware, set it on the active span where you have it:

```ts
import { trace } from '@opentelemetry/api';

export const authedProcedure = publicProcedure.use(async ({ ctx, next }) => {
  // `ctx.user` stands for whatever your auth puts on the context.
  trace.getActiveSpan()?.setAttribute('app.user_id', ctx.user.id);
  return next();
});
```

### 3. Pass the request in: `otelContext`

A tRPC middleware cannot see the HTTP request. Spread `otelContext()` into what `createContext` returns, and the middleware gets the headers (and, on serverless platforms, `waitUntil`). It sits under a symbol key, so it never clashes with your fields.

```ts
import { otelContext } from 'trpc-otel/server';

// Works with a Fetch Headers object (fetch adapter, Next.js app router, Bun, Deno)
// and a Node.js headers object (standalone adapter, Express, Fastify, Next.js pages router).
export const createContext = ({ req }: { req: Request }) => ({
  ...otelContext({ headers: req.headers }),
  // ...your own context
});
```

| You use…                                         | Without `otelContext`                                  | With it                              |
| ------------------------------------------------ | ------------------------------------------------------ | ------------------------------------ |
| batch links with the client entry                | every call in a batch lands in the first call's trace  | each call keeps its caller's trace   |
| a server without HTTP instrumentation            | the caller's trace is not continued                    | the procedure span continues it      |
| streams on Workers or another serverless runtime | the platform may end the span when the handler returns | the span lasts as long as the stream |

On Cloudflare Workers, also pass `waitUntil`:

```ts
export default {
  fetch(req: Request, env: Env, ctx: ExecutionContext) {
    return fetchRequestHandler({
      endpoint: '/trpc',
      req,
      router,
      createContext: () => ({
        ...otelContext({ headers: req.headers, waitUntil: (p) => ctx.waitUntil(p) }),
      }),
    });
  },
};
```

### 4. Optional: the client side

For callers that report their own spans, typically one service calling another. Every call gets a CLIENT span that the server span continues. In a browser it only does something if you registered a browser OpenTelemetry SDK; otherwise it adds no spans and no headers.

```ts
import { createTRPCClient, httpBatchLink } from '@trpc/client';
import { otelLink, traceHeaders } from 'trpc-otel/client';

const client = createTRPCClient<AppRouter>({
  links: [
    otelLink(), // first in the chain
    httpBatchLink({
      url: 'https://api.example.com/trpc',
      headers: (opts) => ({ ...yourHeaders(), ...traceHeaders(opts) }),
    }),
  ],
});
```

- `traceHeaders` works with `httpLink`, `httpBatchLink` and `httpBatchStreamLink`, and returns `{}` when there is nothing to send.
- Streamed queries arrive as a stream only through `httpBatchStreamLink` (or a `splitLink` that routes them there). Their client span stays open until the caller has read the stream, breaks out of it, or the stream fails.
- Cross-origin servers must allow the `traceparent` and `trpc-traceparent` headers in CORS.

### 5. Optional: trace ids in errors

`withTraceId` wraps your error formatter and adds the failed call's trace id, so a bug report leads straight to its trace:

```ts
import { withTraceId } from 'trpc-otel/server';

const t = initTRPC.create({ errorFormatter: withTraceId() });

// Or keep your own formatter:
const t2 = initTRPC.create({
  errorFormatter: withTraceId(({ shape, error }) => ({
    ...shape,
    data: { ...shape.data, reason: error.cause?.message },
  })),
});
```

The client reads it from `error.data.traceId`. It is the trace the procedure span is recorded in. With HTTP instrumentation, all calls of one batch share the request's trace; a later call's own caller is reachable through the span link. Errors raised before any procedure ran (an unknown path, for example) get the active span's trace id. Procedures with their own `.errors()` formatter skip the root formatter and get none.

## Reference

<details>
<summary><b><code>otelMiddleware(options?)</code></b></summary>

| Option           | Default                 | Description                                                                                                                                                                                                                                                                                                                                                    |
| ---------------- | ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `remoteContext`  | `'parent'`              | How to treat trace context sent by the caller. `'parent'` continues the caller's trace. `'link'` starts a new trace with a span link to the caller; use it for public APIs whose callers you do not trust. `'ignore'` does not read it. An already active span (HTTP instrumentation) always stays the parent, with the caller as a link. Needs `otelContext`. |
| `isError`        | 5xx codes and `TIMEOUT` | `(error: TRPCError) => boolean`. Decides which errors mark the span as failed.                                                                                                                                                                                                                                                                                 |
| `attributes`     | none                    | `({ path, type, meta, ctx }) => Attributes`. Extra attributes from the procedure's path, meta or context. `ctx` is the context from `createContext`. Type it with `otelMiddleware<Context, Meta>({ attributes })`.                                                                                                                                             |
| `input`          | `false`                 | Records the procedure input. `'keys'` records the top-level field names in `trpc.input.keys`. A function `(input) => unknown` chooses what goes in `trpc.input`, as JSON cut at 2 KB. Input often holds personal data.                                                                                                                                         |
| `tracerProvider` | global provider         | Use a specific `TracerProvider`.                                                                                                                                                                                                                                                                                                                               |

If a callback throws, the request is unaffected and a warning goes to the OpenTelemetry `diag` logger. Callbacks are skipped when the span is not recording. `otelLink` takes `{ tracerProvider? }` too.

</details>

<details>
<summary><b>Recorded attributes</b></summary>

| Attribute                    | Value                                 | When                                                                                                 |
| ---------------------------- | ------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| span name                    | procedure path, such as `post.byId`   | always; kind `SERVER`, or `CLIENT` for `otelLink`                                                    |
| `rpc.system.name`            | `trpc`                                | always                                                                                               |
| `rpc.method`                 | procedure path                        | always                                                                                               |
| `trpc.procedure.type`        | `query`, `mutation` or `subscription` | always                                                                                               |
| `trpc.stream.outcome`        | `completed`, `cancelled` or `error`   | streams                                                                                              |
| `trpc.stream.chunks`         | chunks sent                           | streams                                                                                              |
| `trpc.stream.first_chunk_ms` | time to the first chunk               | streams                                                                                              |
| `rpc.status_code`            | tRPC error code, such as `NOT_FOUND`  | every failed call                                                                                    |
| `error.type`                 | the same code                         | server errors on server spans; every failure on client spans (the error's name for network failures) |
| `trpc.input.keys`            | top-level input field names           | `input: 'keys'`                                                                                      |
| `trpc.input`                 | what your function returned, as JSON  | `input: (input) => …`                                                                                |

Server errors and every client failure also get the `ERROR` status, with the message in the status description, and an exception event. Errors thrown inside a stream follow the same rule; anything that is not a `TRPCError` counts as a server error.

</details>

<details>
<summary><b>Parent and links of a procedure span</b></summary>

| Situation                                 | Parent            | Links                             |
| ----------------------------------------- | ----------------- | --------------------------------- |
| HTTP instrumentation active               | the HTTP span     | the caller's span, if it sent one |
| no active span, `remoteContext: 'parent'` | the caller's span | none                              |
| no active span, `remoteContext: 'link'`   | none (new trace)  | the caller's span                 |
| `createCaller` inside an active span      | that span         | none                              |

</details>

## Platform notes

<details>
<summary><b>Node.js</b></summary>

Register the SDK with HTTP instrumentation before the server starts (mind the ESM hook above), and call `sdk.shutdown()` on exit so buffered spans are sent. [`examples/express`](examples/express) does both.

</details>

<details>
<summary><b>Next.js</b></summary>

- Register the SDK in `instrumentation.ts`; which SDK depends on where you deploy. [`examples/next`](examples/next) shows a self-hosted Node.js setup and is checked in a real production build (`pnpm verify:next`).
- Next.js creates its own spans per request. Its `executing api route` span ends when the route returns its `Response`, so it can be shorter than the procedure spans under it. The procedure spans are right.
- The Edge runtime is not supported.

</details>

<details>
<summary><b>Cloudflare Workers</b></summary>

- Use [`@microlabs/otel-cf-workers`](https://github.com/evanderkoogh/otel-cf-workers) as the SDK, and pass `ctx.waitUntil` to `otelContext`. Without it, the SDK ends a streamed response's span when the handler returns.
- Tested with `@microlabs/otel-cf-workers` 1.0.0-rc.52, which fails to build with `@opentelemetry/semantic-conventions` 1.45.0; pin that package to 1.33.0.
- The SDK's own HTTP span ends when the handler returns, so for a stream it lasts a few milliseconds. The procedure span covers the stream.

</details>

<details>
<summary><b>AWS Lambda, Vercel serverless functions</b></summary>

Not verified yet. Streams will likely need the platform's `waitUntil`, or a flush before the response ends.

</details>

<details>
<summary><b>Sentry</b></summary>

Sentry's SDK has its own `trpcMiddleware`. Use either that or trpc-otel, not both, or every call produces two spans.

</details>

## Known limitations

- Procedures with their own `.errors()` formatter get no trace id from `withTraceId`.
- Subscriptions written with Observables instead of async generators get a span that ends when the subscription starts.
- Without `otelContext`, calls in a batch cannot be told apart, and streams on serverless platforms are not protected.
- Only a top-level async iterable is traced; promises and iterables nested inside a returned object (jsonl mode) are not.
- Browser `EventSource` cannot send custom headers, so browser SSE subscriptions do not continue the caller's trace. The server span is still recorded.
- If a caller never reads a streamed query's result, its client span never ends and is not exported.

## Setup guide for coding agents

Instructions for an AI coding agent adding trpc-otel to an existing tRPC v11 project. Follow them in order and do not skip the checks.

1. **Check the project.** `@trpc/server` must be 11.10.0 or later and Node.js 22.12 or later. If the project uses tRPC v10, stop: it is not supported.
2. **Install.** Add `trpc-otel`, plus `@opentelemetry/api` if the project does not have it. If the project already has an OpenTelemetry SDK, keep its `@opentelemetry/api` version. Otherwise use `1.10.x`, which matches the current SDK packages (see [step 1](#1-register-an-opentelemetry-sdk)).
3. **Find the base procedure.** Find where `initTRPC` is called and where `t.procedure` is exported (often `publicProcedure`). Add `.use(otelMiddleware())` there, before any other `.use()`. Import it from `trpc-otel/server`; there is no root entry point.
4. **Add `otelContext`.** In `createContext`, spread `...otelContext({ headers: <the request's headers> })` into the returned object. On Cloudflare Workers also pass `waitUntil: (p) => ctx.waitUntil(p)`.
5. **Optional: trace ids in errors.** If the project has no `.errors()` formatters, add `errorFormatter: withTraceId()` to `initTRPC.create()`, or wrap the existing formatter: `withTraceId(existingFormatter)`.
6. **Optional: client.** Only if the calling side already registers an OpenTelemetry SDK: put `otelLink()` first in `links`, and merge `traceHeaders(opts)` into the `headers` of every HTTP link (`httpLink`, `httpBatchLink`, `httpBatchStreamLink`, including those behind a `splitLink`). If the server is on another origin, add `traceparent` and `trpc-traceparent` to its CORS allowed headers.
7. **Do not install or configure an OpenTelemetry SDK or a backend** unless the user asks for it. If none is registered, tell the user that spans appear only after they register one, and point them to [step 1](#1-register-an-opentelemetry-sdk).
8. **Check for duplicates.** If the project uses Sentry's `trpcMiddleware` or another tRPC tracing middleware, ask the user which one to keep.
9. **Verify.** Typecheck the project. If an SDK is registered, call one procedure and confirm a span named after its path is exported; without a backend, temporarily add a `ConsoleSpanExporter` to see it. If HTTP instrumentation is set up, the procedure span should have the HTTP span as its parent; if it is a root span instead in an ES module project, the loader hook from [step 1](#1-register-an-opentelemetry-sdk) is missing.

## Examples

- [`examples/next`](examples/next): Next.js app router, with an OpenTelemetry SDK registered in `instrumentation.ts`.
- [`examples/express`](examples/express): Express with `NodeSDK` and HTTP instrumentation.

## Development

```bash
pnpm install
pnpm lint           # oxlint
pnpm format         # oxfmt
pnpm typecheck
pnpm test           # vitest, on the fetch and standalone adapters
pnpm test:workers   # Cloudflare Workers local runtime (wrangler)
pnpm build          # tsdown, then publint and arethetypeswrong
pnpm verify:next    # production build of examples/next, checked over real HTTP
pnpm bench          # per-call overhead of the middleware
```

## License

MIT
