import { createEndpointTools } from '#nuxt-endpoints/mcp'
import { invokeEndpoint } from '#nuxt-endpoints/server'

export default async function () {
  const tools = createEndpointTools([{ name: 'tags', path: '/api/tags', method: 'get' }])
  return Promise.all(
    [[], ['red'], ['red', 'blue']].map(async (tag) => {
      const result = await invokeEndpoint('/api/tags', 'get', { query: { tag } })
      if (result.status !== 200) throw new Error('Unexpected query rejection')
      const tool = await tools.callTool({ name: 'tags', arguments: { query: { tag } } })
      return { direct: result.body.tag, tool: tool.structuredContent }
    }),
  )
}
