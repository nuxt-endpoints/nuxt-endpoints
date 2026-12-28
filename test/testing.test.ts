import { expect, it } from 'vitest'
import { http, passthrough } from 'msw'
import { setupServer } from 'msw/node'
import { chromium } from 'playwright-core'
import { createEndpointTesting, resolveEndpointMock } from '../src/runtime/testing'
import { toMswHandlers } from '../src/runtime/testing-msw'
import { installEndpointMocks } from '../src/runtime/testing-playwright'

const path = '/items/:id'
const origin = 'https://example.test'
const contract = {
  format: 1,
  fingerprint: 'a'.repeat(64),
  routes: [
    {
      path,
      method: 'get',
      input: {
        params: {
          required: true,
          schema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
        },
      },
      responses: [
        {
          status: 200,
          media: 'application/json',
          schema: { type: 'string', minLength: 2 },
          headers: { 'x-version': { const: '1' } },
        },
        { status: 404, media: 'application/json', schema: { type: 'string' }, headers: {} },
      ],
    },
  ],
} as const
const { mockEndpoint, assertEndpointResponse } = createEndpointTesting(contract)
const user = mockEndpoint(path, {
  method: 'get',
  params: { id: '123' },
  response: { status: 200, body: 'ok', headers: { 'x-version': '1' } },
})
const fallback = mockEndpoint(path, {
  method: 'get',
  resolve: ({ params }) => ({ status: 404, body: 'Missing ' + params.id }),
})
const mocks = [fallback, user]
function invalidMocks() {
  // @ts-expect-error endpoint has no POST
  mockEndpoint(path, { method: 'post', response: { status: 404, body: 'x' } })
  // @ts-expect-error undeclared status
  mockEndpoint(path, { method: 'get', response: { status: 201, body: 'x' } })
  // @ts-expect-error incorrect body
  mockEndpoint(path, { method: 'get', response: { status: 404, body: 1 } })
  // @ts-expect-error required header
  mockEndpoint(path, { method: 'get', response: { status: 200, body: 'x' } })
  // @ts-expect-error mock response and resolve are alternatives
  mockEndpoint(path, {
    method: 'get',
    response: { status: 404, body: 'x' },
    resolve: () => ({ status: 404, body: 'x' }),
  })
}
it.skip('compile-time mock errors', invalidMocks)
it('rejects unexpected JSON, missing headers, wrong status and schema drift without consuming the response', async () => {
  const check = (response: Response) =>
    assertEndpointResponse(path, { method: 'get', response, expectedStatus: 200 })
  const headers = { 'x-version': '1', 'content-type': 'application/json' }
  const response = Response.json('good', { headers })
  await check(response)
  expect(await response.json()).toBe('good')
  for (const bad of [
    Response.json('ok'),
    Response.json('x', { headers }),
    new Response('{', { headers }),
    Response.json('ok', { status: 404 }),
    new Response('html'),
  ]) {
    await expect(check(bad)).rejects.toThrow()
  }
})
it('diagnoses ties and applies unmatched behavior explicitly', async () => {
  await expect(
    resolveEndpointMock([user, user], new Request(origin + '/items/123')),
  ).rejects.toThrow(/Ambiguous/)
  const other = new Request(origin + '/other')
  await expect(resolveEndpointMock(mocks, other)).rejects.toThrow(/Unmatched/)
  expect(await resolveEndpointMock(mocks, other, 'bypass')).toBeUndefined()
})
it('matches static and dynamic descriptors with MSW', async () => {
  const server = setupServer(...toMswHandlers(mocks, { http, passthrough }, origin))
  server.listen({ onUnhandledRequest: 'error' })
  try {
    expect(await (await fetch(origin + '/items/123')).json()).toBe('ok')
    expect(await (await fetch(origin + '/items/abc')).json()).toBe('Missing abc')
  } finally {
    server.close()
  }
})
it.runIf(process.env.NUXT_ENDPOINTS_BROWSER_E2E === '1')(
  'uses the same descriptors in Chromium',
  async () => {
    const browser = await chromium.launch()
    try {
      const page = await browser.newPage({ serviceWorkers: 'block' })
      await installEndpointMocks(page, mocks, origin)
      for (const [id, value] of [
        ['123', 'ok'],
        ['abc', 'Missing abc'],
      ]) {
        const response = await page.goto(origin + '/items/' + id)
        expect(await response?.json()).toBe(value)
      }
    } finally {
      await browser.close()
    }
  },
  30000,
)
