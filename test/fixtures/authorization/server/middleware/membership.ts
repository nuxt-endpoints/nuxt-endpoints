import { z } from 'zod'

export default defineEndpointMiddleware({
  responses: { 409: z.object({ message: z.string() }) },
  provide(event, _, fail) {
    if (event.node.req.headers['x-no-tenant']) return fail(409, { message: 'Missing tenant' })
    return { canRead: true }
  },
})
