# Sending trpc-otel traces to PostHog

PostHog accepts OpenTelemetry traces over OTLP/HTTP and shows them under **Tracing**. This recipe points your OpenTelemetry SDK at PostHog and shows where to find the answers trpc-otel's spans give you.

Checked on 2026-12-01 against PostHog US Cloud (Tracing was in alpha) with `@opentelemetry/sdk-node` 0.301.2 and `@opentelemetry/api` 1.10.0.

## 1. Get the project token

Use the project token, the same `phc_…` token you use to capture events, from **Project settings**. A personal API key does not work here.

## 2. Point the exporter at PostHog

With the standard OTLP exporter (`@opentelemetry/exporter-trace-otlp-http`), set these environment variables for every process that sends spans:

```bash
# US Cloud. For EU Cloud use https://eu.i.posthog.com/i/v1/traces
OTEL_EXPORTER_OTLP_TRACES_ENDPOINT="https://us.i.posthog.com/i/v1/traces"
OTEL_EXPORTER_OTLP_TRACES_HEADERS="Authorization=Bearer <phc_project_token>"
OTEL_SERVICE_NAME="my-api"

# NodeSDK also starts metric and log exporters by default; this endpoint is for traces.
OTEL_METRICS_EXPORTER="none"
OTEL_LOGS_EXPORTER="none"
```

Set the full traces path in `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`. The base variable `OTEL_EXPORTER_OTLP_ENDPOINT` appends its own `/v1/traces`, which PostHog does not serve. Do not use `/i/v0/ai/otel`; it is for AI spans only.

Or pass them in code:

```ts
new OTLPTraceExporter({
  url: 'https://us.i.posthog.com/i/v1/traces',
  headers: { Authorization: 'Bearer <phc_project_token>' },
});
```

On Cloudflare Workers, give `@microlabs/otel-cf-workers` the same values: `exporter: { url, headers: { Authorization: 'Bearer …' } }`.

## 3. Answer the five questions

Open **Tracing** in PostHog. It filters spans by service, status, duration and attributes, and shows each trace as a waterfall. Each check below was run against real trpc-otel spans.

| Question                                   | How                                                                                                                                                                |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Which procedure is slowest?                | Filter spans by attribute `rpc.system.name` = `trpc` and kind Server, then compare operations by duration (p50, p95)                                               |
| Which procedure fails most, and with what? | Same filter, look at error counts per operation, and break down by the `rpc.status_code` attribute                                                                 |
| Where is a slow request spending its time? | Open a slow trace; the waterfall and self time show which child span (database, HTTP call) took the time                                                           |
| Are streams being cut off?                 | Filter by your streaming procedure's name and break down by `trpc.stream.outcome`                                                                                  |
| Which trace is behind this user's error?   | Open `https://us.posthog.com/project/<project-id>/tracing?trace=<traceId>` with the `traceId` from [`withTraceId`](../../README.md#5-optional-trace-ids-in-errors) |

What the checks returned for a demo service with deliberate failures:

- Slowest operations: `ai.chat` (stream, avg 407 ms), `search.products` (avg 384 ms), `checkout.create` (117 ms), `user.byId` (21 ms).
- `checkout.create`: 7 errors, broken down as 4 × `INTERNAL_SERVER_ERROR` and 3 × `TIMEOUT`. `user.byId`: 6 × `NOT_FOUND` with an error count of 0, so they stay out of failure rates.
- In a slow trace, `db.products.search` (379 ms) topped the self-time list.
- `ai.chat`: 16 streams `completed` and 8 `cancelled`.
- The trace of a failed checkout listed the error `payment provider returned 502` on the client and server `checkout.create` spans.

## Things to know

- Tracing is in alpha. Endpoint and UI details may change.
- With HTTP instrumentation on, calls batched into one HTTP request share that request's trace. A batched call's client span then has no server child in its own trace; its server span links back to it.
- New spans take a short while to appear.
