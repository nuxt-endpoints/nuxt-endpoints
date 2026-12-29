import { invokeEndpoint } from '#nuxt-endpoints/server'

export default async function () {
  return Promise.all(
    [[], ['red'], ['red', 'blue']].map(async (tag) => {
      const result = await invokeEndpoint('/api/tags', 'get', { query: { tag } })
      if (result.status !== 200) throw new Error('Unexpected query rejection')
      return result.body.tag
    }),
  )
}
