import { expect, it, vi } from 'vitest'
import { z } from 'zod'
import { installEndpointServer, getEndpointContract, invokeEndpoint } from '../src/runtime/server'
import { createEndpointTools } from '../src/runtime/mcp'

const path = '/api/items/:id'
function setup() {
  const params = z.object({ id: z.string() })
  const definition = {
    params,
    query: z.object({ tag: z.array(z.string()) }),
    summary: 'Find one item',
  }
  const fetch = vi.fn(async (request: Request) =>
    Response.json({ url: request.url, actor: request.headers.get('Authorization') }),
  )
  installEndpointServer(
    { localFetch: (url, init) => fetch(new Request('http://nuxt-endpoints.local' + url, init)) },
    [
      { path, method: 'get', definition, serverResponseMaps: [] },
      {
        path: '/media',
        method: 'get',
        definition: { responses: { 200: { media: 'image/png' } } },
        serverResponseMaps: [],
      },
    ],
    [{ route: path, method: 'get' }, { route: '/api/items/me' }],
  )
  return { params, fetch }
}
it('retains live validators and prevents path parameters from selecting a different route', async () => {
  const { params, fetch } = setup()
  expect(getEndpointContract(path, 'GET').validate.params).toBe(params)
  for (const id of ['me', 'admin?x', 'admin#x', '.', '..', 'a/b', '%2e%2e', 'a\\b', ''])
    await expect(invokeEndpoint(path, 'get', { params: { id } })).rejects.toThrow()
  await expect(invokeEndpoint('/media', 'get', {})).rejects.toThrow(/JSON/)
  await expect(invokeEndpoint(path, 'put', {})).rejects.toThrow(/Unknown/)
  expect(fetch).not.toHaveBeenCalled()
})
it('binds trusted headers separately for concurrent tool callers', async () => {
  const { fetch } = setup()
  const tool = { path, name: 'find', method: 'get' }
  const tools = createEndpointTools([tool])
  expect(() => createEndpointTools([tool, tool])).toThrow(/duplicate/)
  expect(() => createEndpointTools([{ ...tool, path: '/media' }]).listTools()).toThrow(/JSON/)
  const args = { params: { id: 'x y' }, query: { tag: ['a', 'b'] } }
  const results = await Promise.all(
    ['first', 'second'].map((authorization) =>
      tools.callTool({ name: 'find', arguments: args }, { headers: { authorization } }),
    ),
  )
  for (const [i, actor] of ['first', 'second'].entries())
    expect(results[i]).toMatchObject({
      structuredContent: {
        body: { actor, url: 'http://nuxt-endpoints.local/api/items/x%20y?tag=a&tag=b' },
      },
    })
  for (const k of ['headers', 'context', 'approval', 'method', 'path'])
    expect((await tools.callTool({ name: 'find', arguments: { ...args, [k]: {} } })).isError).toBe(
      true,
    )
  expect(fetch).toHaveBeenCalledTimes(2)
})

it('omits private defaults and keeps failures free of response and exception details', async () => {
  const fetch = vi.fn(async () => Response.json({ private: 'secret' }, { status: 403 }))
  const body = z.object({ label: z.string().default('secret'), default: z.string() })
  installEndpointServer(
    { fetch },
    [{ path: '/write', method: 'post', definition: { body }, serverResponseMaps: [] }],
    [],
  )
  const tools = createEndpointTools([{ name: 'write', path: '/write', method: 'post' }])
  const list = JSON.stringify(tools.listTools())
  expect(list).not.toContain('secret')
  expect(list).toContain('"default"')
  const call = { name: 'write', arguments: { body: { default: 'example' } } }
  expect(JSON.stringify(await tools.callTool(call))).not.toContain('secret')
  fetch.mockRejectedValueOnce(new Error('secret'))
  expect(JSON.stringify(await tools.callTool(call))).not.toContain('secret')
})

it('reports route conflicts without exposing route templates or private values to tools', async () => {
  const { fetch } = setup()
  const tools = createEndpointTools([{ name: 'find', path, method: 'get' }])
  const call = { name: 'find', arguments: { params: { id: 'me' }, query: { tag: ['private'] } } }
  const conflict = await tools.callTool(call)
  expect(conflict).toMatchObject({
    isError: true,
    structuredContent: {
      code: 'ENDPOINT_ROUTE_CONFLICT',
      error: expect.stringContaining('parameters'),
    },
  })
  expect(JSON.stringify(conflict)).not.toMatch(/items|private|\/api\//)
  expect(fetch).not.toHaveBeenCalled()
  fetch.mockRejectedValueOnce(
    Object.assign(new Error('private'), { code: 'ENDPOINT_ROUTE_CONFLICT' }),
  )
  call.arguments.params.id = '42'
  expect((await tools.callTool(call)).structuredContent).toEqual({
    error: 'Endpoint invocation failed',
  })
})
