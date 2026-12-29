import { expect, expectTypeOf, it, vi } from 'vitest'
import { z } from 'zod'
import type { EndpointMappedClient } from '../src/runtime/client'
import { decodeEvents } from '../src/runtime/sse'
import { streamResponder } from '../src/runtime/sse-server'

const text = z.string()
type Entry<P extends string, K extends string, E extends number> = {
  path: P
  method: 'get'
  definition: {
    responses: { 200: { media: 'text/event-stream'; events: Record<K, typeof text> } } & Record<
      E,
      typeof text
    >
  }
}
type Routes = { '/a': { get: Entry<'/a', 'alpha', 429> }; '/b': { get: Entry<'/b', 'beta', 503> } }
async function checkUnion(client: EndpointMappedClient<Routes>, path: keyof Routes) {
  const result = await client(path, { method: 'get' }).stream()
  expectTypeOf(result.status).toEqualTypeOf<200 | 429 | 503>()
  if (result.status === 200)
    for await (const message of result.events)
      expectTypeOf(message.event).toEqualTypeOf<'alpha' | 'beta'>()
}
void checkUnion

it('cancels even when no event has been read', async () => {
  const cancel = vi.fn()
  const events = decodeEvents(new ReadableStream({ cancel }), { names: ['a'], maxEventBytes: 256 })
  await events.return()
  await events.return()
  expect(cancel).toHaveBeenCalledOnce()
  expect((await events.next()).done).toBe(true)
})
it('rejects malformed Unicode before encoding an event id', async () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {})
  try {
    const { body } = streamResponder(
      { media: 'text/event-stream', events: { a: text } },
      new AbortController().signal,
    )(200, async function* () {
      yield { event: 'a', id: '\ud800', data: 'hello' }
    })
    await expect(body.getReader().read()).rejects.toThrow(/terminated/)
  } finally {
    log.mockRestore()
  }
})
