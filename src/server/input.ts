import { diag, type Span } from '@opentelemetry/api';
import { ATTR_TRPC_INPUT, ATTR_TRPC_INPUT_KEYS } from '../shared/attributes';

/**
 * - `false` (default): input is never read.
 * - `'keys'`: only the top-level field names of an object input.
 * - a function: receives the raw input and returns what to record. Return `undefined` to
 *   record nothing. The value is written as JSON (strings as-is) and cut at 2 KB.
 */
export type InputCapture = false | 'keys' | ((input: unknown) => unknown);

/** Upper bound, in UTF-8 bytes, of the recorded input. */
export const MAX_INPUT_BYTES = 2048;

/** Reads the raw input and writes it to the span as configured. Never throws. */
export async function captureInput(
  span: Span,
  mode: InputCapture,
  getRawInput: (() => Promise<unknown>) | undefined,
): Promise<void> {
  if (mode === false || !getRawInput) return;
  try {
    const input = await getRawInput();
    if (mode === 'keys') {
      if (input !== null && typeof input === 'object' && !Array.isArray(input)) {
        span.setAttribute(ATTR_TRPC_INPUT_KEYS, Object.keys(input));
      }
      return;
    }
    const value = mode(input);
    if (value === undefined) return;
    const text = typeof value === 'string' ? value : JSON.stringify(value);
    if (text !== undefined) span.setAttribute(ATTR_TRPC_INPUT, truncateUtf8(text, MAX_INPUT_BYTES));
  } catch (ownError) {
    diag.warn('trpc-otel: failed to capture input', ownError);
  }
}

/** Cuts a string to at most `maxBytes` UTF-8 bytes without splitting a character. */
export function truncateUtf8(text: string, maxBytes: number): string {
  // Each UTF-16 code unit is at most 3 UTF-8 bytes, so short strings need no encoding.
  if (text.length * 3 <= maxBytes) return text;
  const bytes = new TextEncoder().encode(text);
  if (bytes.length <= maxBytes) return text;
  let end = maxBytes;
  // Step back over continuation bytes (10xxxxxx) to a character boundary.
  while (end > 0 && ((bytes[end] ?? 0) & 0xc0) === 0x80) end--;
  return new TextDecoder().decode(bytes.subarray(0, end));
}
