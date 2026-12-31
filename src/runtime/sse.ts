import type { InferOutput, ValidatorSchema } from './validator'

export type EventSchemas = Readonly<Record<string, ValidatorSchema>>
export type EndpointMessage<E extends EventSchemas> = {
  [K in keyof E & string]: { event: K; data: InferOutput<E[K]>; id?: string }
}[keyof E & string]
export type StreamMetadata = { names: readonly string[]; maxEventBytes: number }

export async function readStreamResponse(
  response: Response,
  metadata: StreamMetadata,
  signal?: AbortSignal,
) {
  const { headers, status, body } = response
  const media = headers.get('content-type')?.split(';')[0]?.trim().toLowerCase()
  if (status === 200 && media === 'text/event-stream' && body) {
    return { status, ok: true, headers, events: decodeEvents(body, metadata, signal) }
  }
  if (status >= 400 && (media === 'application/json' || media?.endsWith('+json'))) {
    return { status, ok: false, headers, body: (await response.json()) as unknown }
  }
  void body?.cancel().catch(() => {})
  throw new TypeError('Unexpected event stream response')
}

export function decodeEvents(
  body: ReadableStream<Uint8Array>,
  metadata: StreamMetadata,
  signal?: AbortSignal,
) {
  const frames = decodeFrames(body, metadata, signal)
  // An async generator never enters its finally block if returned before
  // its first next(). At that point there is no reader to cancel yet.
  let started = false
  return {
    [Symbol.asyncIterator]() {
      return this
    },
    next() {
      started = true
      return frames.next()
    },
    return() {
      if (!started) {
        started = true
        void body.cancel().catch(() => {})
      }
      return frames.return()
    },
  }
}

async function* decodeFrames(
  body: ReadableStream<Uint8Array>,
  { names, maxEventBytes }: StreamMetadata,
  signal?: AbortSignal,
) {
  const reader = body.getReader()
  const abort = () => {
    void reader.cancel().catch(() => {})
  }
  signal?.addEventListener('abort', abort, { once: true })
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let line: number[] = []
  let afterCR = false
  let size = 0
  let event = ''
  let id: string | undefined
  let data: string[] = []
  try {
    while (true) {
      signal?.throwIfAborted()
      const chunk = await reader.read()
      signal?.throwIfAborted()
      if (chunk.done) break
      for (const byte of chunk.value) {
        // CR terminates a line immediately, even if the next chunk never arrives.
        const pairedLF = afterCR && byte === 10
        afterCR = byte === 13
        if (pairedLF && !size) continue
        if (++size > maxEventBytes) throw new RangeError('SSE frame too large')
        if (pairedLF) continue
        if (byte !== 10 && byte !== 13) {
          line.push(byte)
          continue
        }
        const text = decoder.decode(Uint8Array.from(line))
        line = []
        if (!text) {
          if (data.length) {
            if (!names.includes(event)) throw new TypeError('Unknown SSE event')
            yield {
              event,
              data: JSON.parse(data.join('\n')) as unknown,
              ...(id === undefined ? {} : { id }),
            }
            signal?.throwIfAborted()
          }
          event = ''
          id = undefined
          data = []
          size = 0
          continue
        }
        const colon = text.indexOf(':')
        const field = colon < 0 ? text : text.slice(0, colon)
        const value = colon < 0 ? '' : text.slice(colon + 1).replace(/^ /, '')
        if (field === 'event') event = value
        if (field === 'id' && !value.includes('\0')) id = value
        if (field === 'data') data.push(value)
      }
    }
    if (size) throw new TypeError('Interrupted SSE frame')
  } finally {
    signal?.removeEventListener('abort', abort)
    // A tee can defer cancellation until its other branch finishes.
    abort()
    reader.releaseLock()
  }
}
