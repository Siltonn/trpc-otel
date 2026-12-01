// Every span attribute name this package writes. Do not spell these out anywhere else.
//
// The OTel names are copied from @opentelemetry/semantic-conventions instead of imported,
// because the package has no runtime dependency besides @opentelemetry/api. Importing it
// would also clash on Cloudflare Workers, where @microlabs/otel-cf-workers needs 1.33.0.
// test/attributes.test.ts checks the copies against the stable conventions.

/** OTel RPC semconv: the RPC system. Always `trpc` for this package. */
export const ATTR_RPC_SYSTEM_NAME = 'rpc.system.name';
/** OTel RPC semconv: the method name. The procedure path, such as `post.byId`. */
export const ATTR_RPC_METHOD = 'rpc.method';
/** OTel RPC semconv: status code string. The tRPC error code, such as `NOT_FOUND`. */
export const ATTR_RPC_STATUS_CODE = 'rpc.status_code';
/** OTel general semconv: set only when the call counts as a server error. */
export const ATTR_ERROR_TYPE = 'error.type';

/** `query`, `mutation` or `subscription`. */
export const ATTR_TRPC_PROCEDURE_TYPE = 'trpc.procedure.type';
/** Number of chunks a streamed response yielded. */
export const ATTR_TRPC_STREAM_CHUNKS = 'trpc.stream.chunks';
/** How a streamed response ended: `completed`, `cancelled` or `error`. */
export const ATTR_TRPC_STREAM_OUTCOME = 'trpc.stream.outcome';
/** Milliseconds from the start of the procedure span to the first chunk of a streamed response. */
export const ATTR_TRPC_STREAM_FIRST_CHUNK_MS = 'trpc.stream.first_chunk_ms';

/** Value of `rpc.system.name`. */
export const RPC_SYSTEM_TRPC = 'trpc';

/** Top-level field names of the procedure input. Written only with `input: 'keys'`. */
export const ATTR_TRPC_INPUT_KEYS = 'trpc.input.keys';
/** What the user's `input` function returned, as JSON, cut at 2 KB. Written only then. */
export const ATTR_TRPC_INPUT = 'trpc.input';
