import { invokeEndpoint } from '#nuxt-endpoints/server'

export default defineEventHandler(async () => {
  const response = await invokeEndpoint('/api/json-map', 'post', {
    body: { text: 'hello "world"' },
  })
  return { text: response.body, status: response.status }
})
