// A minimal OTLP/HTTP JSON receiver that keeps every span it is sent. Used by the Workers test
// and by scripts/verify-next.ts.
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface CollectedSpan {
  name: string;
  spanId: string;
  traceId: string;
  parentSpanId: string | undefined;
  /** OTLP SpanKind: 1 internal, 2 server, 3 client. */
  kind: number;
  durationMs: number;
  statusCode: number;
  attributes: Record<string, unknown>;
  /** Span ids this span links to. */
  links: string[];
  serviceName: string | undefined;
}

interface OtlpValue {
  stringValue?: string;
  intValue?: string | number;
  doubleValue?: number;
  boolValue?: boolean;
}

interface OtlpSpan {
  name: string;
  spanId: string;
  traceId: string;
  parentSpanId?: string;
  kind?: number;
  links?: { spanId: string }[];
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  status?: { code?: number };
  attributes?: { key: string; value: OtlpValue }[];
}

interface OtlpBody {
  resourceSpans?: {
    resource?: { attributes?: { key: string; value: OtlpValue }[] };
    scopeSpans?: { spans?: OtlpSpan[] }[];
  }[];
}

const toValue = (value: OtlpValue): unknown =>
  value.stringValue ??
  (value.intValue !== undefined ? Number(value.intValue) : undefined) ??
  value.doubleValue ??
  value.boolValue;

export interface Collector {
  url: string;
  spans: CollectedSpan[];
  close: () => Promise<void>;
}

export async function startCollector(): Promise<Collector> {
  const spans: CollectedSpan[] = [];
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as OtlpBody;
        for (const resource of body.resourceSpans ?? []) {
          const serviceName = resource.resource?.attributes?.find((a) => a.key === 'service.name')
            ?.value.stringValue;
          for (const scope of resource.scopeSpans ?? []) {
            for (const span of scope.spans ?? []) {
              spans.push({
                name: span.name,
                spanId: span.spanId,
                traceId: span.traceId,
                parentSpanId: span.parentSpanId || undefined,
                kind: span.kind ?? 0,
                links: (span.links ?? []).map((link) => link.spanId),
                serviceName,
                durationMs:
                  Number(BigInt(span.endTimeUnixNano) - BigInt(span.startTimeUnixNano)) / 1e6,
                statusCode: span.status?.code ?? 0,
                attributes: Object.fromEntries(
                  (span.attributes ?? []).map((a) => [a.key, toValue(a.value)]),
                ),
              });
            }
          }
        }
      } catch {
        // Not JSON; ignore. The test fails on missing spans instead.
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/v1/traces`,
    spans,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
