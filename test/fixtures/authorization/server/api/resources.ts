import { z } from 'zod'

const readResource = defineExplicitPolicy({
  id: 'resource:read',
  openApi: { description: 'Resource must be visible to the current caller.' },
  evaluate(_, { id }: { id: number }) {
    return id === 1 ? { allow: true, value: { id } } : { allow: false }
  },
})

export default defineEndpoint({
  get: {
    authorization: 'public',
    handler: () => ({ ok: true }),
  },
  post: {
    authorization: { explicit: readResource },
    validate: { body: z.object({ id: z.number() }) },
    responses: { 200: z.object({ id: z.number() }) },
    async handler({ authorize, respond, validated }) {
      const approval = await authorize(validated.body)
      return respond(200, approval.payload, { approval })
    },
  },
})
