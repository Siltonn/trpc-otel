# trpc-otel

OpenTelemetry tracing for [tRPC](https://trpc.io) v11.

- One span per procedure call, named after the procedure path, following the OpenTelemetry RPC conventions.
- Streamed responses (async generators, subscriptions) keep their span open until the stream completes, fails or is cancelled, and spans created inside the generator nest under it.
- Errors are recorded with the tRPC error code; only server-side errors mark the span as failed.
- Optional client side: each call inside an HTTP batch links back to its own caller.
- The trace id of a failed call can be returned to the client, so a bug report leads straight to its trace.
- Runs on Node.js, Bun, Deno, Cloudflare Workers and in browsers. Depends only on `@opentelemetry/api`, and does nothing when no OpenTelemetry SDK is registered.

```ts
// There is no root entry point: import from 'trpc-otel/server' or 'trpc-otel/client'.
import { otelMiddleware } from 'trpc-otel/server';

export const publicProcedure = t.procedure.use(otelMiddleware());
```

## Contents

- [Install](#install)
- [Quick start](#quick-start)
- [You need an OpenTelemetry SDK](#you-need-an-opentelemetry-sdk)
- [Full setup: `otelContext`](#full-setup-otelcontext)
- [Client side (optional)](#client-side-optional)
- [Returning the trace id with errors](#returning-the-trace-id-with-errors)
- [Options](#options)
- [What gets recorded](#what-gets-recorded)
- [Platform notes](#platform-notes)
- [Known limitations](#known-limitations)
- [Setup guide for coding agents](#setup-guide-for-coding-agents)
- [Examples](#examples)
- [Development](#development)

## Install

```bash
npm install trpc-otel @opentelemetry/api
```

| Requirement          | Version                                                          |
| -------------------- | ---------------------------------------------------------------- |
| `@trpc/server`       | `^11.10.0` (peer)                                                |
| `@trpc/client`       | `^11.10.0` (optional peer, only for `trpc-otel/client`)          |
| `@opentelemetry/api` | `^1.9.0` (peer). Use the version your OpenTelemetry SDK expects. |
| Node.js              | `>=22.12`                                                        |

Pick the `@opentelemetry/api` version that matches your SDK, and make sure only one copy is installed. If the SDK registers itself through an older API copy (say 1.9) than the one trpc-otel loads (say 1.10), trpc-otel cannot see the SDK and silently records nothing:

| OpenTelemetry JS SDK                                                                                                   | `@opentelemetry/api` |
| ---------------------------------------------------------------------------------------------------------------------- | -------------------- |
| 3.x packages (`@opentelemetry/sdk-trace`, `@opentelemetry/sdk-node` 0.300 or later)                                    | `1.10.x`             |
| 2.x packages (`@opentelemetry/sdk-trace-base`, `@opentelemetry/sdk-trace-node`, `@opentelemetry/sdk-node` 0.200–0.2xx) | `1.9.x`              |

For a new project, use the 3.x line with api `1.10`.

The package is ESM only. CommonJS projects on Node.js 22.12 or later can still `require('trpc-otel/server')`, because Node.js loads ES modules through `require()`. Jest in CommonJS mode needs its ESM support turned on to load it.

## Quick start

Add the middleware to the procedure all your other procedures build on. Put it first, so its span covers your other middlewares:

```ts
import { initTRPC } from '@trpc/server';
import { otelMiddleware } from 'trpc-otel/server';

const t = initTRPC.create();

export const router = t.router;
export const publicProcedure = t.procedure.use(otelMiddleware());
```

That is the whole basic setup. Each procedure call now produces a span, as long as your app has an OpenTelemetry SDK registered (next section).

To add your own data to the span, such as the user id from your auth middleware, set it on the active span where you have it:

```ts
import { trace } from '@opentelemetry/api';

export const authedProcedure = publicProcedure.use(async ({ ctx, next }) => {
  // `ctx.user` stands for whatever your auth puts on the context.
  trace.getActiveSpan()?.setAttribute('app.user_id', ctx.user.id);
  return next();
});
```

## You need an OpenTelemetry SDK

trpc-otel only talks to the OpenTelemetry API. Your application registers an SDK that decides where spans go: Jaeger, Grafana Tempo, Honeycomb, Sentry, PostHog, or any other OTLP backend. Without an SDK, everything in this package is a no-op.

- Node.js services: follow the [OpenTelemetry JavaScript getting started guide](https://opentelemetry.io/docs/languages/js/getting-started/nodejs/). Enable HTTP instrumentation too; trpc-otel's spans then sit under the HTTP request span.
  - **ES modules:** HTTP and Express instrumentation only patch ES modules after `register('@opentelemetry/instrumentation/hook.mjs', import.meta.url)` has run, in a file you preload with `node --import ./instrumentation.ts server.ts`. Without the hook they silently create no spans, and trpc-otel's spans become trace roots. [`examples/express`](examples/express/instrumentation.ts) shows the setup.
- Next.js: register the SDK in [`instrumentation.ts`](https://nextjs.org/docs/app/guides/open-telemetry). [`examples/next`](examples/next) shows a self-hosted Node.js setup.
- Cloudflare Workers: see [Platform notes](#cloudflare-workers).

To look at traces locally, run Jaeger and point the SDK's OTLP exporter at it:

```bash
docker run --rm -p 16686:16686 -p 4318:4318 jaegertracing/jaeger:latest
```

```bash
export OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=http://localhost:4318/v1/traces
```

Then open http://localhost:16686.

## Full setup: `otelContext`

A tRPC middleware cannot see the HTTP request. `otelContext()` hands it the request headers and, on serverless platforms, the platform's `waitUntil`. Spread it into what `createContext` returns:

```ts
import { otelContext } from 'trpc-otel/server';

export const createContext = ({ req }: { req: Request }) => ({
  ...otelContext({ headers: req.headers }),
  // ...your own context
});
```

It stores its data under a symbol key, so it never clashes with your own context fields.

Add it when any of these apply:

| You use…                                                               | Without `otelContext`                                         | With it                                   |
| ---------------------------------------------------------------------- | ------------------------------------------------------------- | ----------------------------------------- |
| `httpBatchLink` / `httpBatchStreamLink` with `trpc-otel/client`        | every call in a batch is attributed to the first call's trace | each call links to its own caller         |
| a server without HTTP instrumentation                                  | the client's trace is not continued                           | the procedure span continues it           |
| streamed responses on Cloudflare Workers or another serverless runtime | the platform's SDK may end the span when the handler returns  | the span stays open until the stream ends |

`headers` accepts a Fetch `Headers` object or a Node.js headers object, so it works with every adapter:

```ts
// fetch adapter, Next.js app router, Bun, Deno (req.headers is a Headers object)
// standalone adapter, Express, Fastify, Next.js pages router (req.headers is a plain object)
createContext: ({ req }) => ({ ...otelContext({ headers: req.headers }) })

// Cloudflare Workers
fetch(req, env, ctx) {
  return fetchRequestHandler({
    endpoint: '/trpc',
    req,
    router,
    createContext: () => ({
      ...otelContext({ headers: req.headers, waitUntil: (p) => ctx.waitUntil(p) }),
    }),
  });
}
```

## Client side (optional)

The client entry is for callers that report their own spans, typically one service calling another. Every call gets a CLIENT span, and the server's span continues it. In a browser it only does something if you have registered a browser OpenTelemetry SDK; otherwise it adds no spans and no headers.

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

`traceHeaders` works with `httpLink`, `httpBatchLink` and `httpBatchStreamLink`. It writes:

- the standard `traceparent` header, through your SDK's propagator, for the first call in the request;
- `trpc-traceparent`, with one entry per call in batch order, which the server matches to each call.

It returns `{}` when there is nothing to send. Cross-origin requests need `trpc-traceparent` and `traceparent` in the server's CORS `Access-Control-Allow-Headers`.

Streamed queries reach the client as a stream only through `httpBatchStreamLink` (or a `splitLink` that routes them there); that is a tRPC requirement, not ours. The client span of a streamed query stays open until the caller has consumed the stream, breaks out of it, or the stream fails.

## Returning the trace id with errors

`withTraceId` wraps your error formatter and adds the failed call's trace id to the error the client receives:

```ts
import { initTRPC } from '@trpc/server';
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

On the client, read it from `error.data.traceId`, for example to show it in an error message or send it with a bug report. The trace id is the one the procedure span is recorded in. With HTTP instrumentation, all calls in one batch share the HTTP request's trace, which continues the first call's caller; for the other calls, find the caller's trace through the span link on the procedure span. Errors raised before any procedure ran, such as an unknown path, get the trace id of the active span (usually the HTTP request span) instead. Procedures that define their own `.errors()` formatter skip the root formatter, so they get no trace id.

## Options

### `otelMiddleware(options?)`

| Option           | Default                 | Description                                                                                                                                                                                                                                                                                                                                                                                       |
| ---------------- | ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `remoteContext`  | `'parent'`              | How to treat trace context sent by the client. `'parent'` continues the client's trace. `'link'` starts a new trace with a span link to the client span; use it for public APIs whose callers you do not trust. `'ignore'` does not read it. When a span is already active (HTTP instrumentation), that span stays the parent and the client span is always added as a link. Needs `otelContext`. |
| `isError`        | 5xx codes and `TIMEOUT` | `(error: TRPCError) => boolean`. Decides which errors mark the span as failed. See [Errors](#errors).                                                                                                                                                                                                                                                                                             |
| `attributes`     | none                    | `({ path, type, meta, ctx }) => Attributes`. Extra attributes from the procedure's path, meta or context. `ctx` is the context from `createContext`; values your later middlewares add are not there yet. Pass type arguments to type `ctx` and `meta`: `otelMiddleware<Context, Meta>({ attributes })`.                                                                                          |
| `input`          | `false`                 | Records the procedure input. `'keys'` records only the top-level field names in `trpc.input.keys`. A function `(input) => unknown` chooses what to record in `trpc.input`, as JSON cut at 2 KB. Input often contains personal data; record only what you need.                                                                                                                                    |
| `tracerProvider` | global provider         | Use a specific `TracerProvider` instead of the globally registered one.                                                                                                                                                                                                                                                                                                                           |

If a callback throws, the request is unaffected; a warning goes to the OpenTelemetry `diag` logger. Callbacks are skipped when the span is not recording.

### `otelContext({ headers?, waitUntil? })`

See [Full setup](#full-setup-otelcontext).

### `otelLink({ tracerProvider? })` and `traceHeaders(opts)`

See [Client side](#client-side-optional).

## What gets recorded

### Procedure spans

|                       | Value                                   |
| --------------------- | --------------------------------------- |
| Name                  | the procedure path, such as `post.byId` |
| Kind                  | `SERVER` (`CLIENT` for `otelLink`)      |
| `rpc.system.name`     | `trpc`                                  |
| `rpc.method`          | the procedure path                      |
| `trpc.procedure.type` | `query`, `mutation` or `subscription`   |

### Streams

Set when a procedure returns an async iterable, and on client spans of streamed queries and subscriptions.

| Attribute                    | Value                                                                        |
| ---------------------------- | ---------------------------------------------------------------------------- |
| `trpc.stream.outcome`        | `completed`, `cancelled` (client disconnected or stopped reading) or `error` |
| `trpc.stream.chunks`         | number of chunks sent                                                        |
| `trpc.stream.first_chunk_ms` | milliseconds from the start of the span to the first chunk                   |

### Errors

On server spans:

| Attribute         | When                                                           |
| ----------------- | -------------------------------------------------------------- |
| `rpc.status_code` | on every failed call: the tRPC error code, such as `NOT_FOUND` |
| `error.type`      | only for server errors: the same code                          |

Only server errors also get the `ERROR` status, with the error message in the status description, and an exception event. They are the codes that map to HTTP 5xx (`INTERNAL_SERVER_ERROR`, `NOT_IMPLEMENTED`, `BAD_GATEWAY`, `SERVICE_UNAVAILABLE`, `GATEWAY_TIMEOUT`) plus `TIMEOUT`. A `NOT_FOUND` or `UNAUTHORIZED` is the caller's problem and does not show up as a failure in your error rates. Change the rule with `isError`. Errors thrown inside a stream follow the same rule; anything that is not a `TRPCError` counts as a server error.

On client spans (`otelLink`) every failure is an error: `rpc.status_code` when the server sent a tRPC code, `error.type` (the code, or the error's name for network failures), the `ERROR` status and an exception event.

### Input (opt-in)

| Attribute         | When                  |
| ----------------- | --------------------- |
| `trpc.input.keys` | `input: 'keys'`       |
| `trpc.input`      | `input: (input) => …` |

### Parent and links

| Situation                                 | Parent of the procedure span | Links                                   |
| ----------------------------------------- | ---------------------------- | --------------------------------------- |
| HTTP instrumentation active               | the HTTP span                | the client span, if the client sent one |
| no active span, `remoteContext: 'parent'` | the client span              | none                                    |
| no active span, `remoteContext: 'link'`   | none (new trace)             | the client span                         |
| `createCaller` inside an active span      | that span                    | none                                    |

## Platform notes

### Node.js

Register the SDK with HTTP instrumentation before your server starts, and call `sdk.shutdown()` on exit so buffered spans are sent. [`examples/express`](examples/express) does both.

### Next.js

- Register the SDK in `instrumentation.ts`; which SDK depends on where you deploy. [`examples/next`](examples/next) shows a self-hosted Node.js setup and is checked in a real production build (`pnpm verify:next`).
- Next.js creates its own spans for each request. Its `executing api route` span ends when the route handler returns its `Response`, so it can be shorter than the procedure spans under it. The procedure spans have the right durations.
- The Edge runtime is not supported.

### Cloudflare Workers

- Use [`@microlabs/otel-cf-workers`](https://github.com/evanderkoogh/otel-cf-workers) as the SDK.
- Pass `ctx.waitUntil` to `otelContext` (see [Full setup](#full-setup-otelcontext)). Without it, the SDK ends a streamed response's span when the handler returns.
- Tested with `@microlabs/otel-cf-workers` 1.0.0-rc.52. That version fails to build with `@opentelemetry/semantic-conventions` 1.45.0; pin `@opentelemetry/semantic-conventions` to 1.33.0 for it.
- The SDK's own HTTP span ends when the handler returns, so for a streamed response it lasts a few milliseconds. The procedure span covers the stream.

### AWS Lambda, Vercel serverless functions

Not verified yet. Streamed responses will likely need the platform's `waitUntil`, or a flush before the response ends.

### Sentry

Sentry's SDK has its own `trpcMiddleware`. Use either that or trpc-otel, not both, or every call produces two spans.

## Known limitations

- Procedures with their own `.errors()` formatter do not get `withTraceId`'s trace id.
- Subscriptions written with Observables instead of async generators get a span that ends as soon as the subscription starts.
- Without `otelContext`, calls in a batch cannot be told apart, and streams on serverless platforms are not protected.
- Only a top-level async iterable is wrapped. Promises and iterables nested inside a returned object (jsonl mode) are not traced separately.
- Browser `EventSource` cannot send custom headers, so SSE subscriptions from a browser do not continue the client's trace. The server span is still recorded.
- A client span of a streamed query ends only when the caller consumes the stream, breaks out of it or aborts it. If the caller never reads the stream, the span never ends and is not exported.

## Setup guide for coding agents

Instructions for an AI coding agent adding trpc-otel to an existing tRPC v11 project. Follow them in order and do not skip the checks.

1. **Check the project.** `@trpc/server` must be 11.10.0 or later and Node.js 22.12 or later. If the project uses tRPC v10, stop: it is not supported.
2. **Install.** Add `trpc-otel`, plus `@opentelemetry/api` if the project does not have it. If the project already has an OpenTelemetry SDK, keep its `@opentelemetry/api` version. Otherwise use `1.10.x`, which matches the current SDK packages (see [Install](#install)).
3. **Find the base procedure.** Find where `initTRPC` is called and where `t.procedure` is exported (often `publicProcedure`). Add `.use(otelMiddleware())` there, before any other `.use()`. Import it from `trpc-otel/server`; there is no root entry point.
4. **Add `otelContext`.** In `createContext`, spread `...otelContext({ headers: <the request's headers> })` into the returned object. On Cloudflare Workers also pass `waitUntil: (p) => ctx.waitUntil(p)`.
5. **Optional: trace ids in errors.** If the project has no `.errors()` formatters, add `errorFormatter: withTraceId()` to `initTRPC.create()`, or wrap the existing formatter: `withTraceId(existingFormatter)`.
6. **Optional: client.** Only if the calling side already registers an OpenTelemetry SDK: put `otelLink()` first in `links`, and merge `traceHeaders(opts)` into the `headers` of every HTTP link (`httpLink`, `httpBatchLink`, `httpBatchStreamLink`, including those behind a `splitLink`). If the server is on another origin, add `traceparent` and `trpc-traceparent` to its CORS allowed headers.
7. **Do not install or configure an OpenTelemetry SDK or a backend** unless the user asks for it. If none is registered, tell the user that spans appear only after they register one, and point them to [You need an OpenTelemetry SDK](#you-need-an-opentelemetry-sdk).
8. **Check for duplicates.** If the project uses Sentry's `trpcMiddleware` or another tRPC tracing middleware, ask the user which one to keep.
9. **Verify.** Typecheck the project. If an SDK is registered, call one procedure and confirm a span named after its path is exported; without a backend, temporarily add a `ConsoleSpanExporter` to see it. If HTTP instrumentation is set up, the procedure span should have the HTTP span as its parent; if it is a root span instead in an ES module project, the loader hook from [You need an OpenTelemetry SDK](#you-need-an-opentelemetry-sdk) is missing.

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
