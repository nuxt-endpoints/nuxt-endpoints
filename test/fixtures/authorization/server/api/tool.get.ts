import { createEndpointTools } from '#nuxt-endpoints/mcp'
const tools = createEndpointTools([
  {
    name: 'read_resource',
    path: '/api/resources',
    method: 'post',
    description: 'Read one resource',
  },
])
export default async function () {
  const call = { name: 'read_resource', arguments: { body: { id: 1 } } }
  return {
    list: tools.listTools(),
    results: await Promise.all([
      tools.callTool(call),
      tools.callTool(call, { headers: { 'x-no-tenant': '1' } }),
      tools.callTool({ ...call, arguments: { body: { id: 2 } } }),
      tools.callTool({ ...call, arguments: { body: { id: 'bad' } } }),
      tools.callTool({
        ...call,
        arguments: { ...call.arguments, headers: { authorization: 'fake' } },
      }),
      tools.callTool({ name: 'unknown' }),
    ]),
  }
}
