# Sending trpc-otel traces to Sentry

Sentry accepts OpenTelemetry traces directly over OTLP/HTTP, with no Collector. This recipe points your OpenTelemetry SDK at that endpoint and shows where to find the answers trpc-otel's spans give you.

Checked on 2026-12-01 against sentry.io (OTLP trace ingestion was in open beta) with `@opentelemetry/sdk-node` 0.301.2 and `@opentelemetry/api` 1.10.0.

## 1. Get the endpoint and key

Create a project (any platform, for example Node.js), then open **Project Settings → Client Keys (DSN)**. The OpenTelemetry (OTLP) section shows:

- the traces endpoint: `https://o<org-id>.ingest.<region>.sentry.io/api/<project-id>/integration/otlp/v1/traces`
- the public key, used in the `x-sentry-auth` header

## 2. Point the exporter at Sentry

With the standard OTLP exporter (`@opentelemetry/exporter-trace-otlp-http`), set these environment variables for every process that sends spans:

```bash
OTEL_EXPORTER_OTLP_TRACES_ENDPOINT="https://o<org-id>.ingest.us.sentry.io/api/<project-id>/integration/otlp/v1/traces"
OTEL_EXPORTER_OTLP_TRACES_HEADERS="x-sentry-auth=sentry sentry_key=<public-key>"
OTEL_SERVICE_NAME="my-api"

# NodeSDK also starts metric and log exporters by default. Sentry's OTLP endpoint takes traces
# and logs only, so turn off what you do not send.
OTEL_METRICS_EXPORTER="none"
OTEL_LOGS_EXPORTER="none"
```

Or pass them in code:

```ts
new OTLPTraceExporter({
  url: 'https://o<org-id>.ingest.us.sentry.io/api/<project-id>/integration/otlp/v1/traces',
  headers: { 'x-sentry-auth': 'sentry sentry_key=<public-key>' },
});
```

On Cloudflare Workers, give `@microlabs/otel-cf-workers` the same values: `exporter: { url, headers: { 'x-sentry-auth': '…' } }`.

> [!WARNING]
> Sentry's own SDK has a `trpcMiddleware`. Use it or trpc-otel, not both, or every call produces two spans. Sentry also does not support mixing its SDK's tracing with OTLP tracing in one service.

## 3. Answer the five questions

All of these are in **Explore → Traces**. Each query below was run against real trpc-otel spans.

| Question                                   | Where          | Query                                                                                                                                                                              |
| ------------------------------------------ | -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Which procedure is slowest?                | Aggregate mode | `rpc.system.name:trpc span.kind:server`, group by `span.name`, show `avg(span.duration)` and `p95(span.duration)`                                                                  |
| Which procedure fails most, and with what? | Aggregate mode | same filter, group by `span.name`, `rpc.status_code`, `error.type`, `span.status`                                                                                                  |
| Where is a slow request spending its time? | Trace view     | open a slow `search.products`-style span; its child spans (database, HTTP calls) show where the time went                                                                          |
| Are streams being cut off?                 | Aggregate mode | `span.name:<your streaming procedure> span.kind:server`, group by `trpc.stream.outcome`, show `avg(tags[trpc.stream.chunks,number])`                                               |
| Which trace is behind this user's error?   | Trace view     | open `https://<org>.sentry.io/explore/traces/trace/<traceId>` with the `traceId` from [`withTraceId`](../../README.md#5-optional-trace-ids-in-errors), or search `trace:<traceId>` |

What the checks returned for a demo service with deliberate failures:

- `checkout.create`: 4 × `INTERNAL_SERVER_ERROR` and 3 × `TIMEOUT`, all with `span.status: error`. `user.byId`: 6 × `NOT_FOUND`, recorded with `span.status: ok`, so they stay out of failure rates.
- `ai.chat`: 16 streams `completed` (5 chunks on average) and 8 `cancelled` (2 chunks), matching the clients that stopped reading.
- The trace of a failed checkout showed caller page load → client span → `POST` → `checkout.create` → `http.payments.charge` and `db.orders.insert`.

## Things to know

- **Span events are dropped** at ingestion, so exception events never arrive. trpc-otel also puts the error message in the span status, which Sentry keeps.
- **Span links** (how each call in an HTTP batch points to its caller) show in the trace view but cannot be searched or filtered.
- **Array attributes** such as `trpc.input.keys` are stored and shown, but cannot be searched.
- **Numeric attributes** need the typed form in aggregates: `tags[trpc.stream.chunks,number]`, `tags[trpc.stream.first_chunk_ms,number]`.
- **The trace summary's "Errors" count** counts Sentry error events, not failed spans. Filter by `span.status:error` to find failed calls.
- New spans take up to a minute to become searchable.
