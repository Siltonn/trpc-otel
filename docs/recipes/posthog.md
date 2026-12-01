# Sending trpc-otel traces to PostHog

By the end you will have every tRPC procedure call as a span in PostHog Tracing, and a way to answer each of these questions:

1. Which procedure is slowest?
2. Which procedure fails most, and with which error?
3. Where does a slow request spend its time?
4. Are streams being cut off?
5. Which trace is behind the error a user reported?

Tested on 2026-12-01 with PostHog US Cloud (Tracing in alpha), `@opentelemetry/sdk-node` 0.301.2 and `@opentelemetry/api` 1.10.0. The demo in [`examples/backends`](../../examples/backends) sends data that exercises all five.

## Before you start

trpc-otel is set up as in the [README](../../README.md#setup): `otelMiddleware()` on your base procedure, `otelContext()` in `createContext`, and `withTraceId()` as the error formatter for question 5.

## 1. Copy the project token

In PostHog, open **Project settings** and copy the **Project token** (it starts with `phc_`). This is the token you use to capture events. A personal API key does not work.

## 2. Install the OpenTelemetry SDK

```bash
npm install @opentelemetry/sdk-node @opentelemetry/exporter-trace-otlp-http \
  @opentelemetry/instrumentation-http @opentelemetry/instrumentation
```

## 3. Add `instrumentation.ts`

Copy this file next to your server entry. It is the same file the demo uses.

```ts
// OpenTelemetry setup for a Node.js service. Load it before the app:
//   node --env-file=.env --import ./instrumentation.ts server.ts
// The exporter reads its endpoint and headers from OTEL_EXPORTER_OTLP_TRACES_ENDPOINT and
// OTEL_EXPORTER_OTLP_TRACES_HEADERS, so the same file works for Sentry, PostHog or any OTLP backend.
import { register } from 'node:module';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { HttpInstrumentation } from '@opentelemetry/instrumentation-http';
import { NodeSDK } from '@opentelemetry/sdk-node';

// Lets HTTP instrumentation patch ES modules loaded after this file.
register('@opentelemetry/instrumentation/hook.mjs', import.meta.url);

export const sdk = new NodeSDK({
  traceExporter: new OTLPTraceExporter(),
  instrumentations: [new HttpInstrumentation()],
});
sdk.start();

// Send buffered spans before the process exits.
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    void sdk.shutdown().finally(() => process.exit(0));
  });
}
```

## 4. Set the environment

Put these in `.env`, with your token:

```bash
OTEL_SERVICE_NAME=my-api
OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=https://us.i.posthog.com/i/v1/traces
OTEL_EXPORTER_OTLP_TRACES_HEADERS=Authorization=Bearer <phc_project_token>
OTEL_METRICS_EXPORTER=none
OTEL_LOGS_EXPORTER=none
```

- EU Cloud projects use `https://eu.i.posthog.com/i/v1/traces`.
- Set the full path in `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`. The base variable `OTEL_EXPORTER_OTLP_ENDPOINT` appends its own `/v1/traces`, which PostHog does not serve.
- The last two lines matter: `NodeSDK` also starts metric and log exporters by default, and without them it keeps logging export failures.

## 5. Start the server with it

```bash
node --env-file=.env --import ./instrumentation.ts server.ts
```

Call a few procedures. Spans show up under **Tracing** within a minute or two.

## 6. Answer the five questions

Open **Tracing**. Every question starts from the same two filters, so trpc-otel's procedure spans are all you see:

- span attribute `rpc.system.name` equals `trpc`
- span kind is **Server**

**1. Which procedure is slowest?** Compare operations (the span name is the procedure path) by p50 and p95 duration.

**2. Which procedure fails most, and with which error?** Sort operations by error count, then break the spans down by the span attribute `rpc.status_code`. Only server errors (5xx codes and `TIMEOUT`) count as errors; caller errors such as `NOT_FOUND` appear in the breakdown with an error count of 0.

**3. Where does a slow request spend its time?** Open a slow span's trace. The waterfall shows its child spans, and the self time shows which one the time went to.

**4. Are streams being cut off?** Filter on your streaming procedure's name and break down by the span attribute `trpc.stream.outcome` (`completed`, `cancelled`, `error`). `trpc.stream.chunks` has the number of chunks sent.

**5. Which trace is behind the error a user reported?** Take the `traceId` from the error the user saw (`error.data.traceId`) and open:

```
https://us.posthog.com/project/<project-id>/tracing?trace=<traceId>
```

The error message is listed on the failed span.

## Limitations

- Tracing is in alpha; endpoint and UI details may change.
- With HTTP instrumentation, calls batched into one HTTP request share that request's trace. The second call's client span then has no server child in its own trace; the server span links back to it.
