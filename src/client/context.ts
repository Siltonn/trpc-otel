import type { Context } from '@opentelemetry/api';
import type { Operation } from '@trpc/client';

/**
 * Key under which `otelLink` stores the client span's context on `op.context`, where
 * `traceHeaders` finds it. A symbol stays out of the user's own context fields.
 */
const SPAN_CONTEXT_KEY: unique symbol = Symbol.for('trpc-otel.client-span-context');

export function setOperationContext(op: Operation, value: Context): void {
  (op.context as Record<symbol, unknown>)[SPAN_CONTEXT_KEY] = value;
}

export function getOperationContext(op: Operation | undefined): Context | undefined {
  const value = op ? (op.context as Record<symbol, unknown>)[SPAN_CONTEXT_KEY] : undefined;
  return value != null && typeof value === 'object' ? (value as Context) : undefined;
}
