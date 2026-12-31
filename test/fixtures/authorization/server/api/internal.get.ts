import { getEndpointContract, invokeEndpoint } from '#nuxt-endpoints/server'

export default async function () {
  const contract = getEndpointContract('/api/resources', 'POST')
  const valid = contract.validate.body.safeParse({ id: 1 }).success
  const results = await Promise.all([
    invokeEndpoint('/api/resources', 'POST', { body: { id: 1 } }),
    invokeEndpoint('/api/resources', 'post', { body: { id: 2 } }),
    invokeEndpoint('/api/resources', 'post', { body: { id: 1 }, headers: { 'x-no-tenant': '1' } }),
    // @ts-expect-error Invalid wire input is also rejected at runtime.
    invokeEndpoint('/api/resources', 'post', { body: { id: 'bad' } }),
  ])
  const first = results[0]
  const id: number | undefined = first.status === 200 ? first.body.id : undefined
  return { valid, id, statuses: results.map((r) => r.status) }
}
