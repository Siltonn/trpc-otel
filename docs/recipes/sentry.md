# Sending trpc-otel traces to Sentry

By the end you will have every tRPC procedure call as a span in Sentry, and a query for each of these questions:

1. Which procedure is slowest?
2. Which procedure fails most, and with which error?
3. Where does a slow request spend its time?
4. Are streams being cut off?
5. Which trace is behind the error a user reported?

Tested on 2026-12-01 with sentry.io (OTLP ingestion in open beta), `@opentelemetry/sdk-node` 0.301.2 and `@opentelemetry/api` 1.10.0. The demo in [`examples/backends`](../../examples/backends) sends data that exercises all five.

## Before you start

trpc-otel is set up as in the [README](../../README.md#setup): `otelMiddleware()` on your base procedure, `otelContext()` in `createContext`, and `withTraceId()` as the error formatter for question 5.

## 1. Create a project and copy two values

1. In Sentry, create a project. Pick **Node.js** as the platform.
2. Open **Settings → Projects → (your project) → Client Keys (DSN)**.
3. In the **OpenTelemetry (OTLP)** section, copy:
   - the **traces endpoint**, which looks like `https://o<org-id>.ingest.us.sentry.io/api/<project-id>/integration/otlp/v1/traces`
   - the **public key**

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

Put these in `.env`, with the two values from step 1:

```bash
OTEL_SERVICE_NAME=my-api
OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=https://o<org-id>.ingest.us.sentry.io/api/<project-id>/integration/otlp/v1/traces
OTEL_EXPORTER_OTLP_TRACES_HEADERS=x-sentry-auth=sentry sentry_key=<public-key>
OTEL_METRICS_EXPORTER=none
OTEL_LOGS_EXPORTER=none
```

The last two lines matter: `NodeSDK` also starts metric and log exporters by default, and without them it keeps logging export failures.

## 5. Start the server with it

```bash
node --env-file=.env --import ./instrumentation.ts server.ts
```

Call a few procedures. Spans show up in **Explore → Traces** within about a minute.

## 6. Answer the five questions

Each link opens **Explore → Traces** with the query filled in. Replace `<org>` with your organization slug.

**1. Which procedure is slowest?** Server spans grouped by procedure, sorted by average duration.

- Query: `rpc.system.name:trpc span.kind:server`, group by `span.name`, show `count()`, `avg(span.duration)`, `p95(span.duration)`
- [Open in Sentry](https://<org>.sentry.io/explore/traces/?query=rpc.system.name%3Atrpc%20span.kind%3Aserver&aggregateField=%7B%22groupBy%22%3A%22span.name%22%7D&aggregateField=%7B%22yAxes%22%3A%5B%22count%28%29%22%2C%22avg%28span.duration%29%22%2C%22p95%28span.duration%29%22%5D%7D&mode=aggregate&aggregateSort=-avg%28span.duration%29&statsPeriod=24h)

**2. Which procedure fails most, and with which error?** Failed calls grouped by procedure and tRPC error code. Rows with `span.status` `error` are server errors (5xx codes and `TIMEOUT`); rows with `ok`, such as `NOT_FOUND`, are caller errors that trpc-otel records without marking the span failed.

- Query: `rpc.system.name:trpc span.kind:server has:rpc.status_code`, group by `span.name`, `rpc.status_code`, `span.status`, show `count()`
- [Open in Sentry](https://<org>.sentry.io/explore/traces/?query=rpc.system.name%3Atrpc%20span.kind%3Aserver%20has%3Arpc.status_code&aggregateField=%7B%22groupBy%22%3A%22span.name%22%7D&aggregateField=%7B%22groupBy%22%3A%22rpc.status_code%22%7D&aggregateField=%7B%22groupBy%22%3A%22span.status%22%7D&aggregateField=%7B%22yAxes%22%3A%5B%22count%28%29%22%5D%7D&mode=aggregate&aggregateSort=-count%28%29&statsPeriod=24h)

**3. Where does a slow request spend its time?** In the results of question 1, switch to the span samples, sort by duration, and open the slowest span. The trace view shows its child spans (database queries, outgoing HTTP calls) with their durations.

**4. Are streams being cut off?** Streamed procedures grouped by how the stream ended (`completed`, `cancelled`, `error`), with the average number of chunks sent.

- Query: `rpc.system.name:trpc span.kind:server has:trpc.stream.outcome`, group by `span.name`, `trpc.stream.outcome`, show `count()`, `avg(tags[trpc.stream.chunks,number])`
- [Open in Sentry](https://<org>.sentry.io/explore/traces/?query=rpc.system.name%3Atrpc%20span.kind%3Aserver%20has%3Atrpc.stream.outcome&aggregateField=%7B%22groupBy%22%3A%22span.name%22%7D&aggregateField=%7B%22groupBy%22%3A%22trpc.stream.outcome%22%7D&aggregateField=%7B%22yAxes%22%3A%5B%22count%28%29%22%2C%22avg%28tags%5Btrpc.stream.chunks%2Cnumber%5D%29%22%5D%7D&mode=aggregate&aggregateSort=-count%28%29&statsPeriod=24h)

**5. Which trace is behind the error a user reported?** Take the `traceId` from the error the user saw (`error.data.traceId`) and open:

```
https://<org>.sentry.io/explore/traces/trace/<traceId>
```

## Limitations

- Span events are dropped at ingestion, so exception events never arrive. trpc-otel also writes the error message into the span status, which Sentry keeps.
- Span links, which tie each call in an HTTP batch to its caller, appear in the trace view but cannot be searched.
- Array attributes such as `trpc.input.keys` are stored but cannot be searched.
- Numeric attributes need the typed form in queries, for example `tags[trpc.stream.chunks,number]`.
- The **Errors** count in a trace summary counts Sentry error events, not failed spans. Use `span.status:error` to find failed calls.
- Do not also enable Sentry's own `trpcMiddleware` or its SDK's tracing in the same service: every call would produce two spans.
