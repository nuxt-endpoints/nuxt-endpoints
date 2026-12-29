import { z } from 'zod'

export default defineEndpoint({
  authorization: 'public',
  validate: { params: z.object({ group: z.string(), id: z.string() }) },
  handler: ({ validated }) => ({ id: validated.params.id }),
})
