import {
  context,
  propagation,
  SpanKind,
  trace,
  type Span,
  type SpanContext,
} from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { W3CTraceContextPropagator } from '@opentelemetry/core';
import {
  InMemorySpanExporter,
  type ReadableSpan,
  SimpleSpanProcessor,
  TracerProvider,
} from '@opentelemetry/sdk-trace';

export const exporter = new InMemorySpanExporter();
export const provider = new TracerProvider({
  spanProcessors: [new SimpleSpanProcessor({ exporter })],
});

/** Registers the in-memory SDK globally, the way a user's NodeSDK would. */
export function registerOtel(): void {
  trace.setGlobalTracerProvider(provider);
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
  propagation.setGlobalPropagator(new W3CTraceContextPropagator());
}

/** Removes every global registration, as if no SDK had ever been installed. */
export function unregisterOtel(): void {
  trace.disable();
  context.disable();
  propagation.disable();
}

export const testTracer = (): ReturnType<typeof trace.getTracer> => trace.getTracer('test');

/** Runs `fn` inside a new active span and ends the span afterwards. */
export async function inSpan<T>(name: string, fn: (span: Span) => Promise<T>): Promise<T> {
  return testTracer().startActiveSpan(name, async (span) => {
    try {
      return await fn(span);
    } finally {
      span.end();
    }
  });
}

export const finishedSpans = (): ReadableSpan[] => exporter.getFinishedSpans();

export function durationMs(span: ReadableSpan): number {
  return span.duration[0] * 1e3 + span.duration[1] / 1e6;
}

export function parentId(span: ReadableSpan): string | undefined {
  return span.parentSpanContext?.spanId;
}

export function spanId(span: ReadableSpan): string {
  return span.spanContext().spanId;
}

/** Waits until a finished span matches, because some spans end after the response does. */
export async function waitForSpan(
  predicate: (span: ReadableSpan) => boolean,
  timeoutMs = 2000,
): Promise<ReadableSpan> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const found = finishedSpans().find(predicate);
    if (found) return found;
    if (Date.now() > deadline) {
      const names = finishedSpans().map((s) => s.name);
      throw new Error(`span not found within ${timeoutMs}ms; finished: ${names.join(', ')}`);
    }
    await sleep(10);
  }
}

export const spanNamed = (name: string): Promise<ReadableSpan> =>
  waitForSpan((s) => s.name === name);

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Formats a span context as a W3C traceparent value. */
export function toTraceparent(spanContext: SpanContext): string {
  const flags = spanContext.traceFlags.toString(16).padStart(2, '0');
  return `00-${spanContext.traceId}-${spanContext.spanId}-${flags}`;
}

/** Finished spans of one kind, optionally filtered by name. */
export function spansOfKind(kind: SpanKind, name?: string): ReadableSpan[] {
  return finishedSpans().filter((s) => s.kind === kind && (name === undefined || s.name === name));
}

export const serverSpanNamed = (name: string): Promise<ReadableSpan> =>
  waitForSpan((s) => s.kind === SpanKind.SERVER && s.name === name);

export const clientSpanNamed = (name: string): Promise<ReadableSpan> =>
  waitForSpan((s) => s.kind === SpanKind.CLIENT && s.name === name);
