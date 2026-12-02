---
'trpc-otel': patch
---

Use tRPC's own types instead of hand-written copies: `TraceHeadersOptions` now takes tRPC's `Operation`, and `ErrorFormatterOptionsLike` is now read from `TRPCErrorFormatter`. No runtime change.
