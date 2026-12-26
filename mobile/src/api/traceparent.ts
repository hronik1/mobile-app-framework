const TRACE_ID_BYTES = 16
const SPAN_ID_BYTES = 8

export type Trace = { traceparent: string; traceId: string }

function randomHex(bytes: number): string {
  const buffer = crypto.getRandomValues(new Uint8Array(bytes))
  if (buffer.every((byte) => byte === 0)) buffer[bytes - 1] = 1
  return Array.from(buffer, (byte) => byte.toString(16).padStart(2, "0")).join(
    "",
  )
}

export function newTrace(): Trace {
  const traceId = randomHex(TRACE_ID_BYTES)
  return {
    traceparent: `00-${traceId}-${randomHex(SPAN_ID_BYTES)}-01`,
    traceId,
  }
}

let lastTraceId: string | null = null

export function recordTrace(traceId: string): void {
  lastTraceId = traceId
}

export function lastRecordedTraceId(): string | null {
  return lastTraceId
}

export async function attachTraceparent(request: Request): Promise<Request> {
  const trace = newTrace()
  request.headers.set("traceparent", trace.traceparent)
  recordTrace(trace.traceId)
  return request
}
