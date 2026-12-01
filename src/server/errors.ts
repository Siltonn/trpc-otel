import { diag, SpanStatusCode, type Span } from '@opentelemetry/api';
import type { TRPC_ERROR_CODE_KEY, TRPCError } from '@trpc/server';
import { ATTR_ERROR_TYPE, ATTR_RPC_STATUS_CODE } from '../shared/attributes';
import { rememberTraceId } from './trace-id';

/** Codes that map to an HTTP 5xx status, plus TIMEOUT. */
const SERVER_ERROR_CODES: ReadonlySet<TRPC_ERROR_CODE_KEY> = new Set<TRPC_ERROR_CODE_KEY>([
  'INTERNAL_SERVER_ERROR',
  'NOT_IMPLEMENTED',
  'BAD_GATEWAY',
  'SERVICE_UNAVAILABLE',
  'GATEWAY_TIMEOUT',
  'TIMEOUT',
]);

/** What tRPC reports for anything thrown that is not a TRPCError. */
const UNKNOWN_ERROR_CODE: TRPC_ERROR_CODE_KEY = 'INTERNAL_SERVER_ERROR';

export type IsError = (error: TRPCError) => boolean;

export const defaultIsError: IsError = (error) => SERVER_ERROR_CODES.has(error.code);

/** Structural check, so the server entry has no runtime import of `@trpc/server`. */
export function isTRPCError(error: unknown): error is TRPCError {
  return (
    error instanceof Error &&
    error.name === 'TRPCError' &&
    typeof (error as { code?: unknown }).code === 'string'
  );
}

function decide(error: TRPCError, isError: IsError): boolean {
  if (isError === defaultIsError) return defaultIsError(error);
  try {
    return isError(error);
  } catch (callbackError) {
    diag.warn('trpc-otel: isError threw, falling back to the default rule', callbackError);
    return defaultIsError(error);
  }
}

/**
 * Applies the error rule to a span. `rpc.status_code` is always written. `error.type`,
 * the exception event and the ERROR status are written together, and only when the error
 * counts as a server error. Anything that is not a TRPCError always counts. The span's
 * trace id is remembered for `withTraceId` whether or not the error counts.
 */
export function recordError(span: Span, error: unknown, isError: IsError): void {
  rememberTraceId(error, span);
  const trpcError = isTRPCError(error) ? error : undefined;
  const code: TRPC_ERROR_CODE_KEY = trpcError?.code ?? UNKNOWN_ERROR_CODE;
  span.setAttribute(ATTR_RPC_STATUS_CODE, code);

  if (trpcError && !decide(trpcError, isError)) return;

  span.setAttribute(ATTR_ERROR_TYPE, code);
  const exception = error instanceof Error ? error : String(error);
  span.recordException(exception);
  // Sentry's OTLP intake drops span events, so the message also goes into the status.
  span.setStatus({
    code: SpanStatusCode.ERROR,
    message: error instanceof Error ? error.message : String(error),
  });
}
