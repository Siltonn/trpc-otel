/**
 * Request headers in any shape a tRPC adapter hands to `createContext`: a Fetch `Headers`
 * object (fetch, Next.js app router, Workers) or a Node.js headers record (standalone,
 * Express, Next.js pages router).
 */
export type HeadersLike =
  | { get(name: string): string | null }
  | Readonly<Record<string, string | readonly string[] | undefined>>;

/** Registers a promise the platform must wait for before shutting down, such as `ctx.waitUntil`. */
export type WaitUntil = (promise: Promise<unknown>) => void;

export interface OtelContextOptions {
  /** The incoming request headers. Needed to link each call in a batch to its client span. */
  headers?: HeadersLike | undefined;
  /**
   * The platform's `waitUntil`, on Cloudflare Workers and other serverless runtimes. Keeps
   * streamed responses traced until the stream ends instead of until the handler returns.
   */
  waitUntil?: WaitUntil | undefined;
}

/**
 * Key under which `otelContext` stores request information on the tRPC context. A symbol
 * keeps it out of the user's field names, and tRPC's `{ ...ctx, ...overrides }` merge keeps it.
 * `Symbol.for` makes two copies of this package (different versions) agree on the key.
 */
export const OTEL_CONTEXT_KEY: unique symbol = Symbol.for('trpc-otel.context');

export interface OtelContext {
  readonly [OTEL_CONTEXT_KEY]: OtelContextOptions;
}

/**
 * Carries the request headers and the platform's `waitUntil` into the tRPC context, where
 * `otelMiddleware` reads them. Spread it into the object `createContext` returns:
 *
 * ```ts
 * createContext: ({ req }) => ({ ...otelContext({ headers: req.headers }), user })
 * ```
 */
export function otelContext(options: OtelContextOptions = {}): OtelContext {
  return { [OTEL_CONTEXT_KEY]: { headers: options.headers, waitUntil: options.waitUntil } };
}

/** Reads what `otelContext` stored, or nothing if the user did not call it. */
export function readOtelContext(ctx: unknown): OtelContextOptions | undefined {
  if (ctx == null || typeof ctx !== 'object') return undefined;
  const value = (ctx as Partial<OtelContext>)[OTEL_CONTEXT_KEY];
  return value != null && typeof value === 'object' ? value : undefined;
}

/** Reads one header, case-insensitively. Repeated Node.js headers are joined with commas. */
export function getHeader(headers: HeadersLike, name: string): string | undefined {
  if (typeof (headers as { get?: unknown }).get === 'function') {
    return (headers as { get(name: string): string | null }).get(name) ?? undefined;
  }
  const record = headers as Readonly<Record<string, string | readonly string[] | undefined>>;
  const value = record[name] ?? record[findKey(record, name) ?? ''];
  if (value === undefined) return undefined;
  return typeof value === 'string' ? value : value.join(',');
}

/** Lists header names, lower-cased, for the propagator's `keys()`. */
export function headerKeys(headers: HeadersLike): string[] {
  const maybeIterable = headers as { keys?: () => Iterable<string> };
  if (typeof maybeIterable.keys === 'function') return [...maybeIterable.keys()];
  return Object.keys(headers).map((key) => key.toLowerCase());
}

function findKey(record: object, name: string): string | undefined {
  const lower = name.toLowerCase();
  return Object.keys(record).find((key) => key.toLowerCase() === lower);
}
