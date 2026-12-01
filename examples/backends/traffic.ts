// A calling service with its own SDK and trpc-otel/client. Simulates 24 page loads: a batch of
// two calls, a checkout that sometimes fails, and a streamed chat that a third of users close
// after two tokens. Prints the trace id of each failed checkout, as a user's bug report would.
import { trace } from '@opentelemetry/api';
import {
  createTRPCClient,
  httpBatchLink,
  httpBatchStreamLink,
  splitLink,
  type TRPCClientError,
} from '@trpc/client';
import { otelLink, traceHeaders } from 'trpc-otel/client';
import { sdk } from './instrumentation.ts';
import type { AppRouter } from './server.ts';

const url = `http://127.0.0.1:${process.env.PORT ?? 3077}`;
const client = createTRPCClient<AppRouter>({
  links: [
    otelLink(),
    splitLink({
      condition: (op) => op.path === 'ai.chat',
      true: httpBatchStreamLink({ url, headers: traceHeaders }),
      false: httpBatchLink({ url, headers: traceHeaders }),
    }),
  ],
});
const tracer = trace.getTracer('example-client');
const failures: string[] = [];

for (let i = 1; i <= 24; i++) {
  await tracer.startActiveSpan(`page.load #${i}`, async (span) => {
    await Promise.allSettled([client.user.byId.query(i), client.search.products.query(`q${i}`)]);
    try {
      await client.checkout.create.mutate(i);
    } catch (error) {
      const traceId = (
        (error as TRPCClientError<AppRouter>).data as { traceId?: string } | undefined
      )?.traceId;
      failures.push(`order ${i}: ${(error as Error).message}  traceId=${traceId}`);
    }
    let tokens = 0;
    for await (const _ of await client.ai.chat.query()) {
      if (i % 3 === 0 && ++tokens === 2) break;
    }
    span.end();
  });
}

console.log('\nFailed checkouts, with the trace id each user would see:');
for (const line of failures) console.log(`  ${line}`);
await sdk.shutdown();
