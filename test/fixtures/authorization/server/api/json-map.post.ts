import { z } from 'zod'

export default defineEndpoint({
  authorization: 'public',
  validate: { body: { 'application/json': z.object({ text: z.string() }) } },
  responses: { 200: z.string() },
  handler: ({ validated }) => validated.body.text,
})
