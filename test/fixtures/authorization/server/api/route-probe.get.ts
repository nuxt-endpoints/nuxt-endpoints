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
  return { allowed, conflicts, executions: executionCount() - before }
})
