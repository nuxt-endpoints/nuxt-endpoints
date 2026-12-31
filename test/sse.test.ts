import { expect, it, vi } from 'vitest'
import { effectScope } from 'vue'
import { z } from 'zod'
import { decodeEvents, readStreamResponse } from '../src/runtime/sse'
import { streamMetadata, streamResponder } from '../src/runtime/sse-server'
import { createEndpointClient, type EndpointCall } from '../src/runtime/client'
import { useEndpointStream } from '../src/runtime/use-endpoint-stream'

const sse = { names: ['delta', 'done'], maxEventBytes: 256 }
const contract = { media: 'text/event-stream', events: { delta: z.string(), done: z.boolean() } }
const responses = { 200: contract, 429: z.object({ message: z.string() }) }
type Call = EndpointCall<{
  path: '/events'
  method: 'post'
  definition: { responses: typeof responses }
}>
async function collect<T>(events: AsyncIterable<T>) {
  const values: T[] = []
  for await (const message of events) values.push(message)
  return values
}
function split(text: string) {
  const bytes = new TextEncoder().encode(text)
  return new ReadableStream<Uint8Array>({
    start(c) {
      for (const b of bytes) c.enqueue(Uint8Array.of(b))
      c.close()
    },
  })
}
it('decodes split UTF8, multiline JSON, CRLF, ids and comments', async () => {
  const text = ': hi\r\n\r\nevent: delta\r\nid: 1\r\ndata: "🌸"\r\ndata:  \r\n\r\n'
  expect(await collect(decodeEvents(split(text), sse))).toEqual([
    { event: 'delta', data: '🌸', id: '1' },
  ])
})
it.each([
  'event: delta\ndata: 1\n',
  'event: delta\ndata: {\n\n',
  'event: no\ndata: 1\n\n',
  ':'.repeat(300),
])('rejects malformed frames', async (text) => {
  await expect(collect(decodeEvents(split(text), sse))).rejects.toThrow()
})
it('keeps opaque media separate and rejects incompatible declarations', () => {
  expect(streamMetadata({ responses })).toEqual({ ...sse, maxEventBytes: 65536 })
  expect(streamMetadata({ responses: { 200: { media: contract.media } } })).toBeUndefined()
  for (const events of [Object.create(null) as Record<string, never>, { 'bad\n': z.string() }])
    expect(() => streamMetadata({ responses: { 200: { ...contract, events } } })).toThrow()
  expect(() =>
    streamMetadata({
      responses,
      idempotency: { enabled: true, headerName: 'key', required: true },
    }),
  ).toThrow()
  expect(() =>
    streamMetadata({ responses, authorization: { approve: () => true } as never }),
  ).toThrow()
})
it('applies backpressure and runs generator cleanup on reader cancellation', async () => {
  const closed = vi.fn()
  let count = 0
  const { body } = streamResponder(contract, new AbortController().signal)(
    200,
    async function* ({ signal }) {
      try {
        while (true) {
          count++
          yield { event: 'delta', data: 'ok' }
        }
      } finally {
        closed(signal.aborted)
      }
    },
  )
  expect(count).toBe(0)
  const controller = new AbortController()
  const events = decodeEvents(body, sse, controller.signal)
  expect((await events.next()).value).toEqual({ event: 'delta', data: 'ok' })
  expect(count).toBe(1)
  controller.abort()
  await expect(events.next()).rejects.toThrow()
  expect(closed).toHaveBeenCalledWith(true)
})
it('fails closed on invalid, non-JSON or oversized event data', async () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {})
  try {
    for (const data of [true, 1n, new Date(), 'x'.repeat(100)]) {
      const { body } = streamResponder(
        { ...contract, maxEventBytes: 50 },
        new AbortController().signal,
      )(200, async function* () {
        yield { event: 'delta', data }
      })
      await expect(new Response(body).text()).rejects.toThrow('SSE stream terminated')
    }
    expect(log).toHaveBeenCalledTimes(4)
  } finally {
    log.mockRestore()
  }
})
it('preserves POST, headers, body and status narrowing with no retries', async () => {
  const raw = vi.fn(async (_path: string, _options: Record<string, unknown>) => ({
    status: 200,
    ok: true,
    headers: new Headers({ 'content-type': 'text/event-stream' }),
    _data: split('event: done\ndata: true\n\n'),
  }))
  const client = createEndpointClient(
    [{ path: '/events', method: 'post', mediaResponse: true, sse }],
    { fetcher: Object.assign(async () => {}, { raw }) },
  )
  const call = client('/events', {
    method: 'post',
    body: { q: 1 },
    headers: { foo: 'yes' },
  }) as unknown as Call
  const result = await call.stream()
  expect(raw).toHaveBeenCalledOnce()
  const options = raw.mock.calls[0]![1]
  expect(options).toMatchObject({
    method: 'post',
    retry: 0,
    body: { q: 1 },
    responseType: 'stream',
  })
  const headers = new Headers(options.headers as HeadersInit)
  expect(headers.get('foo')).toBe('yes')
  expect(headers.get('accept')).toBe('text/event-stream')
  if (result.status === 200) {
    for await (const message of result.events) {
      if (message.event === 'done') {
        const value: boolean = message.data
        expect(value).toBe(true)
      } else {
        const text: string = message.data
        expect(text).toBeTruthy()
      }
    }
  } else if (result.status === 429) {
    const error: string = result.body.message
    expect(error).toBeTruthy()
  }
  await expect(
    readStreamResponse(Response.json({ message: 'busy' }, { status: 429 }), sse),
  ).resolves.toMatchObject({ status: 429, body: { message: 'busy' } })
  await expect(readStreamResponse(Response.json({}), sse)).rejects.toThrow(/Unexpected/)
})
it('starts explicitly and stops when its Vue scope closes', async () => {
  const scope = effectScope()
  let signal: AbortSignal | undefined
  const stream = scope.run(() =>
    useEndpointStream(
      () => ({
        stream: async (options) => {
          signal = options.signal
          return {
            status: 200 as const,
            events: (async function* () {
              yield 1
              yield 2
            })(),
          }
        },
      }),
      { initial: () => 0, reduce: (value, n) => value + n },
    ),
  )!
  expect(signal).toBeUndefined()
  await stream.start()
  expect(stream.data.value).toBe(3)
  expect(stream.state.value).toBe('complete')
  const pending = stream.start()
  scope.stop()
  await pending
  expect(signal!.aborted).toBe(true)
  expect(stream.state.value).toBe('stopped')
})
it('decodes CR-only and mixed line endings even when split across chunks', async () => {
  const input = 'event: delta\rdata: "A"\r\revent: done\r\ndata: true\n\r\n'
  expect(await collect(decodeEvents(split(input), sse))).toEqual([
    { event: 'delta', data: 'A' },
    { event: 'done', data: true },
  ])
})

it.each([false, true])('releases one tee branch independently (started=%s)', async (started) => {
  const [first, other] = new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(new TextEncoder().encode('event: done\ndata: true\n\n'))
    },
  }).tee()
  const events = decodeEvents(first, sse)
  try {
    if (started) await events.next()
    await events.return()
    expect(first.locked).toBe(false)
    const reader = other.getReader()
    try {
      expect((await reader.read()).done).toBe(false)
    } finally {
      reader.releaseLock()
    }
  } finally {
    if (!other.locked) await other.cancel()
  }
})
