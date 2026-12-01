# Backend demo

Sends traces that answer the five questions in the [Sentry](../../docs/recipes/sentry.md) and [PostHog](../../docs/recipes/posthog.md) recipes, so you can check your setup end to end.

```bash
pnpm install && pnpm build          # in the repository root
cd examples/backends
cp .env.sentry.example .env         # or .env.posthog.example; then fill in the values
pnpm demo
```

- `instrumentation.ts` is the OpenTelemetry setup the recipes use.
- `server.ts` is a tRPC API with a slow procedure, caller and server errors, and a streamed procedure.
- `traffic.ts` is a calling service using `trpc-otel/client`. It prints the trace id of each failed checkout.
