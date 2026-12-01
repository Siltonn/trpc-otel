import {
  diag,
  isSpanContextValid,
  propagation,
  ROOT_CONTEXT,
  trace,
  type Context,
  type Link,
  type SpanContext,
  type TextMapGetter,
} from '@opentelemetry/api';
import { getHeader, headerKeys, type HeadersLike } from './context';

/** Our header: one W3C traceparent per call in the batch, comma separated, in batch order. */
export const TRPC_TRACEPARENT_HEADER = 'trpc-traceparent';

/** Headers longer than this are dropped without being parsed. */
export const MAX_TRPC_TRACEPARENT_LENGTH: number = 8 * 1024;

/**
 * How to treat trace context sent by the client.
 * - `parent`: continue the client's trace.
 * - `link`: start a new trace and add a span link to the client span.
 * - `ignore`: do not read it.
 */
export type RemoteContextMode = 'parent' | 'link' | 'ignore';

export interface ResolvedParent {
  parent: Context;
  links: Link[];
}

// W3C Trace Context: version-traceid-parentid-flags, lower-case hex. Version ff is invalid;
// version 00 has exactly four fields, future versions may append more after a dash.
const TRACEPARENT = /^([\da-f]{2})-([\da-f]{32})-([\da-f]{16})-([\da-f]{2})(-.*)?$/;

/** Parses one traceparent value strictly. Returns undefined for anything malformed. */
export function parseTraceparent(value: string): SpanContext | undefined {
  const match = TRACEPARENT.exec(value.trim());
  if (!match) return undefined;
  const [, version, traceId, spanId, flags, rest] = match as unknown as [
    string,
    string,
    string,
    string,
    string,
    string | undefined,
  ];
  if (version === 'ff' || (version === '00' && rest !== undefined)) return undefined;
  const spanContext: SpanContext = {
    traceId,
    spanId,
    traceFlags: Number.parseInt(flags, 16),
    isRemote: true,
  };
  // Rejects all-zero ids.
  return isSpanContextValid(spanContext) ? spanContext : undefined;
}

/**
 * Returns the `index`-th entry of a `trpc-traceparent` header without splitting the whole
 * header. Oversized headers are dropped.
 */
export function pickTraceparent(header: string, index: number): SpanContext | undefined {
  if (header.length > MAX_TRPC_TRACEPARENT_LENGTH) return undefined;
  if (!Number.isInteger(index) || index < 0) return undefined;
  let start = 0;
  for (let i = 0; i < index; i++) {
    const comma = header.indexOf(',', start);
    if (comma === -1) return undefined;
    start = comma + 1;
  }
  const end = header.indexOf(',', start);
  const entry = header.slice(start, end === -1 ? undefined : end);
  return entry.trim() === '' ? undefined : parseTraceparent(entry);
}

const headersGetter: TextMapGetter<HeadersLike> = {
  keys: (carrier) => headerKeys(carrier),
  get: (carrier, key) => getHeader(carrier, key),
};

/**
 * Finds the client span for this call: the `batchIndex`-th entry of `trpc-traceparent` when
 * that header is present, otherwise whatever the global propagator extracts from the
 * standard headers. A present but unusable `trpc-traceparent` yields nothing; it does not
 * fall back, so calls in a batch are never attributed to another call's span.
 */
export function findRemoteSpanContext(
  headers: HeadersLike,
  batchIndex: number,
): SpanContext | undefined {
  const ours = getHeader(headers, TRPC_TRACEPARENT_HEADER);
  if (ours !== undefined) {
    const found = pickTraceparent(ours, batchIndex);
    if (!found && ours.trim() !== '') {
      diag.debug('trpc-otel: dropped an invalid or oversized trpc-traceparent entry');
    }
    return found;
  }
  const extracted = propagation.extract(ROOT_CONTEXT, headers, headersGetter);
  const spanContext = trace.getSpanContext(extracted);
  return spanContext && isSpanContextValid(spanContext) ? spanContext : undefined;
}

/**
 * Decides the parent and links of the procedure span (design decision 5). An active span,
 * typically from HTTP instrumentation, always stays the parent and the client span becomes
 * a link. Without one, `remoteContext` decides.
 */
export function resolveParent(
  active: Context,
  mode: RemoteContextMode,
  headers: HeadersLike | undefined,
  batchIndex: number,
): ResolvedParent {
  if (mode === 'ignore' || headers === undefined) return { parent: active, links: [] };

  const remote = findRemoteSpanContext(headers, batchIndex);
  if (!remote) return { parent: active, links: [] };

  const activeSpanContext = trace.getSpanContext(active);
  if (activeSpanContext && isSpanContextValid(activeSpanContext)) {
    return { parent: active, links: [{ context: remote }] };
  }
  if (mode === 'parent') {
    return { parent: trace.setSpanContext(active, remote), links: [] };
  }
  // 'link': a new trace. Drop any invalid span left on the active context.
  return { parent: trace.deleteSpan(active), links: [{ context: remote }] };
}
