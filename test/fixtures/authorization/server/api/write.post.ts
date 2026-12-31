import actor from '../middleware/actor'
import { z } from 'zod'

let writes = 0
const policy = definePolicy<{ id: string }>()({
  id: 'resource:write',
  requires: { actor },
  guard: ({ context }) => context.actor === 'owner',
  approve: ({ input }) =>
    input.id === 'allowed!' ? { allow: true, value: input.id } : { allow: false },
})
export default defineEndpoint({
  authorization: policy,
  validate: { body: z.object({ id: z.string().transform((value) => value + '!') }) },
  responses: { 200: z.object({ id: z.string(), writes: z.number() }) },
  async handler(event) {
    const approval = await event.authorize(event.validated.body)
    return event.respond(200, { id: approval.payload, writes: ++writes }, { approval })
  },
})
