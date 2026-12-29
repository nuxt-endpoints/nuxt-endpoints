import { z } from 'zod'
import membership from '../middleware/membership'

const canStream = definePolicy({
  id: 'progress:read',
  requires: { membership },
  guard: ({ context }) => context.membership.canRead,
})

export default defineEndpoint({
  authorization: canStream,
  validate: { body: z.object({ prompt: z.string() }) },
  responses: {
    200: {
      media: 'text/event-stream',
      events: { delta: z.object({ text: z.string() }), done: z.boolean() },
    },
    429: z.object({ message: z.string() }),
  },
  handler(event) {
    const text = event.validated.body.prompt
    if (!text) return event.respond(429, { message: 'Slow down' })
    function checkInvalidEvents() {
      // @ts-expect-error undeclared event
      event.stream(200, async function* () {
        yield { event: 'unknown', data: true }
      })
      // @ts-expect-error wrong event payload
      event.stream(200, async function* () {
        yield { event: 'done', data: 1 }
      })
    }
    if (import.meta.dev && text === 'typecheck-only') checkInvalidEvents()
    return event.stream(200, async function* ({ signal }) {
      signal.throwIfAborted()
      yield { comment: 'hello' }
      yield { event: 'delta', data: { text }, id: '1' }
      if (text === 'fail-after-start') {
        await new Promise((resolve) => setTimeout(resolve, 60))
        throw new Error('private producer failure')
      }
      yield { event: 'done', data: true }
    })
  },
})
