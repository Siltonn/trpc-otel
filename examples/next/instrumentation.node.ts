// The app's own OpenTelemetry setup for a self-hosted Node.js deployment. trpc-otel does not
// install or configure an SDK; on Vercel or other platforms use the SDK they recommend.
import { context, propagation, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { W3CTraceContextPropagator } from '@opentelemetry/core';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { BatchSpanProcessor, TracerProvider } from '@opentelemetry/sdk-trace';

const provider = new TracerProvider({
  resource: resourceFromAttributes({ 'service.name': 'trpc-otel-example-next' }),
  // Sends to OTEL_EXPORTER_OTLP_TRACES_ENDPOINT, or http://localhost:4318/v1/traces.
  spanProcessors: [new BatchSpanProcessor({ exporter: new OTLPTraceExporter() })],
});

context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
propagation.setGlobalPropagator(new W3CTraceContextPropagator());
trace.setGlobalTracerProvider(provider);

process.once('SIGTERM', () => {
  void provider.shutdown().finally(() => process.exit(0));
});
