import { createEndpointTools } from '#nuxt-endpoints/mcp'
import { invokeEndpoint } from '#nuxt-endpoints/server'
import { executionCount } from '../other-route'

export default defineEventHandler(async () => {
  const before = executionCount()
  const lookup = (group: string, id: string) =>
    invokeEndpoint('/api/lookup/:group/:id', 'GET', { params: { group, id } })
  const [allowed, ...conflicts] = await Promise.all([
    lookup('members', '東京 + Zürich').then((result) => result.body),
    lookup('staff', 'me').catch((error) => error.code),
    lookup('admin', '42').catch((error) => error.code),
  ])
  const tools = createEndpointTools([
    { name: 'lookup', path: '/api/lookup/:group/:id', method: 'GET' },
  ])
  const tool = await tools.callTool({
    name: 'lookup',
    arguments: { params: { group: 'admin', id: '42' } },
  })
  return { allowed, conflicts, tool, executions: executionCount() - before }
})
