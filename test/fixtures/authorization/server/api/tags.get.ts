import { z } from 'zod'

export default defineEndpoint({
  authorization: 'public',
  validate: {
    query: z.object({ tag: z.array(z.string()), filter: z.array(z.string()).optional() }),
  },
  responses: {
    200: z.object({ tag: z.array(z.string()), filter: z.array(z.string()).optional() }),
  },
  handler: ({ validated }) => validated.query,
})
