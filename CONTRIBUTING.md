# Contributing

Thanks for helping. Bug reports, fixes and documentation improvements are all welcome. For a new feature or option, open an issue first so we can agree on it before you write code.

## Setup

You need Node.js 22.18 or later (`.nvmrc` pins the version used for development) and pnpm.

```bash
pnpm install
pnpm build
```

## Commands

```bash
pnpm lint           # oxlint
pnpm format         # oxfmt
pnpm typecheck
pnpm test           # vitest, on the fetch and standalone adapters
pnpm test:workers   # Cloudflare Workers local runtime (wrangler)
pnpm build          # tsdown, then publint and arethetypeswrong
pnpm verify:next    # production build of examples/next, checked over real HTTP
pnpm bench          # per-call overhead of the middleware
```

CI runs lint, format check, typecheck, the tests (also against tRPC 11.10.0, the oldest supported version), the Workers test and the build. `main` only accepts changes through pull requests with CI passing.

## Rules for code in `src/`

- No `node:` imports. The same build runs on Node.js, Bun, Deno, Cloudflare Workers and in browsers.
- No runtime dependencies. `@opentelemetry/api`, `@trpc/server` and `@trpc/client` are peer dependencies.
- No imports from `@trpc/server/unstable-core-do-not-import` or of tRPC's internal types.
- Tracing must never make a request fail. Callbacks, input capture and header parsing run inside `try`/`catch` and report through the OpenTelemetry `diag` API.
- A span is ended exactly once on every path.
- Span attribute names live in `src/shared/attributes.ts` and nowhere else.

## Pull requests

- Keep each pull request to one change, with tests for behaviour changes.
- Add a changeset for anything users will notice: run `pnpm changeset` and describe the change.
- Say in the description what you ran to check it.
