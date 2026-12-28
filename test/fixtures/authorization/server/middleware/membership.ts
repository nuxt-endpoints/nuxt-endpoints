import { z } from 'zod'

export default defineEndpointMiddleware({
  responses: { 409: z.object({ message: z.string() }) },
  provide(event, _, fail) {
    const headers = event.req.headers
    if (headers instanceof Headers ? headers.has('x-no-tenant') : headers['x-no-tenant']) {
      return fail(409, { message: 'Missing tenant' })
    }
    return { canRead: true }
  },
})
