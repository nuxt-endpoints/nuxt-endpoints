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
  const rejected = await tools.callTool(call)
  expect(rejected.structuredContent).toEqual({ error: 'Endpoint returned HTTP 403', status: 403 })
  expect(JSON.stringify(rejected)).not.toContain('secret')
  expect(fetch).toHaveBeenCalledTimes(1)
  fetch.mockRejectedValueOnce(new Error('secret'))
  const thrown = await tools.callTool(call)
  expect(thrown.structuredContent).toEqual({ error: 'Endpoint invocation failed' })
  expect(JSON.stringify(thrown)).not.toContain('secret')
  expect(fetch).toHaveBeenCalledTimes(2)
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

function testTool(
  definition: Parameters<typeof installEndpointServer>[1][number]['definition'],
  localFetch = async () => Response.json({}),
) {
  installEndpointServer(
    { localFetch },
    [{ path: '/api/test', method: 'post', definition, serverResponseMaps: [] }],
    [{ route: '/api/test', method: 'post' }],
  )
  return createEndpointTools([{ name: 'test', path: '/api/test', method: 'post' }])
}

it('redacts nested schema annotations and preserves literal $ref fields', () => {
  const schema = {
    '~standard': { version: 1 as const, vendor: 'test', validate: (value: unknown) => ({ value }) },
    jsonSchema: {
      type: 'object',
      properties: { $ref: { type: 'string' } },
      propertyNames: { type: 'string', default: 'private' },
      unevaluatedProperties: { type: 'string', examples: ['private'] },
    },
  }
  const list = testTool({ body: { 'application/json': schema } }).listTools()
  expect(JSON.stringify(list)).toContain('"$ref"')
  expect(JSON.stringify(list)).not.toContain('private')
  const ref = { ...schema, jsonSchema: { type: 'object', properties: { x: { $ref: '#/foo' } } } }
  expect(() => testTool({ body: ref }).listTools()).toThrow(/standalone/)
})

it('rejects unsupported queries and computes requiredness across alternatives', () => {
  for (const value of [z.object({ a: z.string() }), z.array(z.array(z.number()))]) {
    expect(() => testTool({ query: z.object({ value }) }).listTools()).toThrow(/flat/)
  }
  const query = z.union([z.object({ a: z.string() }), z.object({ b: z.string() })])
  expect(testTool({ query }).listTools().tools[0]?.inputSchema.required).toContain('query')
  expect(
    testTool({ query: z.union([query, z.object({})]) }).listTools().tools[0]?.inputSchema.required,
  ).not.toContain('query')
})

it('reports only known recovery codes for idempotent conflicts', async () => {
  for (const code of ['IDEMPOTENCY_REQUEST_IN_FLIGHT', 'IDEMPOTENCY_LEASE_LOST', 'private']) {
    const t = testTool(
      { idempotency: { enabled: true, headerName: 'idempotency-key', required: true } },
      async () =>
        Response.json(
          { code, detail: 'private' },
          { status: 409, headers: { 'content-type': 'application/problem+json' } },
        ),
    )
    const result = await t.callTool({ name: 'test' }, { idempotencyKey: 'one' })
    expect(JSON.stringify(result)).not.toContain('private')
    if (code !== 'private') expect(result.structuredContent).toMatchObject({ code, status: 409 })
  }
})

it('discovers required and optional Zod inputs without executing async callbacks', async () => {
  const preprocess = vi.fn(async (value: unknown) => value)
  const schema = z.object({ id: z.string() })
  const required = testTool({ body: z.preprocess(preprocess, schema) })
  expect(required.listTools().tools[0]?.inputSchema.required).toEqual(['body'])
  expect(await required.callTool({ name: 'test', arguments: { body: { id: 'x' } } })).toMatchObject(
    { isError: false },
  )
  const optional = testTool({ body: z.preprocess(preprocess, schema.optional()) })
  expect(optional.listTools().tools[0]?.inputSchema.required).toEqual([])
  expect(preprocess).not.toHaveBeenCalled()
})
