import membership from '../middleware/membership'
import { z } from 'zod'

const readResource = definePolicy<{ id: number }>()({
  id: 'resource:read',
  requires: { membership },
  guard: ({ context }) => context.membership.canRead,
  openApi: { description: 'Resource must be visible to the current caller.' },
  approve({ input: { id } }) {
    return id === 1 ? { allow: true, value: { id } } : { allow: false }
  },
})

export default defineEndpoint({
  get: {
    authorization: 'public',
    handler: () => ({ ok: true }),
  },
  post: {
    authorization: readResource,
    validate: { body: z.object({ id: z.number() }) },
    responses: { 200: z.object({ id: z.number() }) },
    async handler({ authorize, respond, validated }) {
      const approval = await authorize(validated.body)
      return respond(200, approval.payload, { approval })
    },
  },
})
