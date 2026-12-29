import { createEndpointTools } from '#nuxt-endpoints/mcp'
const tools = createEndpointTools([{ name: 'write', path: '/api/write', method: 'post' }])
export default async function () {
  const owner = { headers: { 'x-actor': 'owner' } }
  const call = (id: string) => ({ name: 'write', arguments: { body: { id } } })
  return [
    await tools.callTool(call('allowed')),
    await tools.callTool(call('denied'), owner),
    await tools.callTool(call('allowed'), { ...owner, signal: AbortSignal.abort() }),
    await tools.callTool(call('allowed'), owner),
  ]
}
