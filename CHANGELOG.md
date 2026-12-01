# trpc-otel

## 0.1.0

### Minor Changes

- First release: OpenTelemetry tracing for tRPC v11.
  
  - `trpc-otel/server`: `otelMiddleware()` creates one SERVER span per procedure call, keeps streamed responses traced until the stream completes, fails or is cancelled, and records tRPC error codes with only server errors marked as failures. `otelContext()` passes request headers and `waitUntil` from `createContext`, so each call in an HTTP batch rejoins its caller's trace and streams on serverless platforms stay traced. `withTraceId()` adds the failed call's trace id to error responses. Options: `remoteContext`, `isError`, `attributes`, `input`, `tracerProvider`.
  - `trpc-otel/client`: `otelLink()` creates a CLIENT span per call, and `traceHeaders()` sends `traceparent` and `trpc-traceparent` with httpLink, httpBatchLink and httpBatchStreamLink.
  - Runs on Node.js 22.12+, Bun, Deno, Cloudflare Workers and browsers. ESM only; depends only on `@opentelemetry/api`.
