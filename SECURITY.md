# Security policy

## Supported versions

Security fixes go into the latest published version of `trpc-otel`. Until 1.0, that is the newest 0.x release.

## Reporting a vulnerability

Please do not open a public issue. Report it privately through GitHub: open the repository's **Security** tab and choose **Report a vulnerability**. Only the maintainer can see the report.

Include:

- the `trpc-otel`, `@trpc/server` and `@opentelemetry/api` versions
- the runtime (Node.js, Bun, Deno, Cloudflare Workers, browser) and tRPC adapter
- what an attacker can do, and the steps or code to reproduce it

Areas that matter most for this package:

- parsing of the `traceparent` and `trpc-traceparent` request headers sent by clients
- data recorded on spans, such as procedure input when the `input` option is used
- anything that lets a request fail or slow down because of tracing

Vulnerabilities in OpenTelemetry SDKs, tRPC or a tracing backend belong with those projects.
