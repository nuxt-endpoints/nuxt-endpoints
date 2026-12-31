import { expect, it, vi } from 'vitest'
import { z } from 'zod'
import { installEndpointServer, getEndpointContract, invokeEndpoint } from '../src/runtime/server'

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
