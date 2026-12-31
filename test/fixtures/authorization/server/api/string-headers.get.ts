import { setResponseHeader } from 'h3'
import { z } from 'zod'

export default defineEndpoint({
  authorization: 'public',
  validate: { query: z.object({ mode: z.enum(['plain', 'event', 'respond']) }) },
  responses: { 200: z.string() },
  handler(event) {
    const value = '東京 "test"'
    const length = new TextEncoder().encode(value).byteLength
    if (event.validated.query.mode === 'event') {
      setResponseHeader(event, 'Content-Type', 'application/vnd.example+json')
      setResponseHeader(event, 'Content-Length', length)
      return value
    }
    setResponseHeader(event, 'Content-Type', 'text/plain')
    if (event.validated.query.mode === 'plain') return value
    return event.respond(200, value, {
      headers: { 'Content-Type': 'application/json', 'Content-Length': String(length) },
    })
  },
})
