import { z } from 'zod'
import { generateWirePackage } from '../src/codegen/wire'
import { definePolicy } from '../src/runtime/authorization'
import type { WireContract } from '../src/runtime/external'
import { expect, it, vi } from 'vitest'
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
      await page
        .context()
        .addCookies([{ name: 'session', value: 'private', url: origin, httpOnly: true }])
      const cookieMock = mockEndpoint(path, {
        method: 'get',
        params: { id: 'cookie' },
        resolve: ({ headers }) => ({ status: 404, body: headers.get('cookie') ?? 'missing' }),
      })
      await installEndpointMocks(page, [...mocks, cookieMock], origin)
      for (const [id, value] of [
        ['123', 'ok'],
        ['cookie', 'session=private'],
        ['abc', 'Missing abc'],
      ]) {
        const response = await page.goto(origin + '/items/' + id)
        expect(await response?.json()).toBe(value)
      }
      const log = vi.spyOn(console, 'error').mockImplementation(() => {})
      try {
        await installEndpointMocks(page, [], origin, 'error')
        await expect(page.goto(origin + '/missing', { timeout: 5000 })).rejects.toThrow(
          /net::ERR_FAILED/,
        )
        expect(log).toHaveBeenCalledWith(
          '[nuxt-endpoints] Mock resolution failed',
          expect.objectContaining({ message: expect.stringContaining('Unmatched endpoint mock') }),
        )
      } finally {
        log.mockRestore()
      }
    } finally {
      await browser.close()
    }
  },
  30000,
)

it('validates each exported response with its own required and optional headers', async () => {
  const route = { path: '/private', method: 'get' }
  const files = generateWirePackage(
    { enabled: true, outputDir: 'out', packageName: 'example', include: [route] },
    [
      {
        ...route,
        definition: {
          authorization: definePolicy({ id: 'private', guard: () => false }),
          responses: {
            403: {
              body: z.string(),
              headers: { 'x-app': z.literal('yes'), 'x-extra': z.literal('ok').optional() },
            },
          },
        },
      },
    ],
  )
  const generated = JSON.parse(files['index.d.ts'].split('contract: ')[1]!) as WireContract
  const testing = createEndpointTesting(generated)
  const check = (body: unknown, headers?: HeadersInit) =>
    testing.assertEndpointResponse(route.path, {
      method: route.method,
      response: Response.json(body, { status: 403, headers }),
    })
  await check({ statusCode: 403 })
  await check('denied', { 'X-App': 'yes' })
  await check('denied', { 'x-app': 'yes', 'x-extra': 'ok' })
  await expect(check('denied')).rejects.toThrow(/Missing header x-app/)
  await expect(check('denied', { 'x-app': 'yes', 'x-extra': 'no' })).rejects.toThrow(
    /Invalid x-extra/,
  )
  await expect(check({ statusCode: 401 }, { 'x-app': 'yes' })).rejects.toThrow(/response body/)
})

it('supports union types, optional mock headers and explicit content types', async () => {
  const type = 'application/json; charset=utf-8'
  const testing = createEndpointTesting({
    ...contract,
    routes: [
      {
        ...contract.routes[0],
        responses: [
          {
            status: 200,
            media: 'application/json',
            schema: { type: ['string', 'number'] },
            headers: { 'content-type': { const: type } },
            optionalHeaders: ['content-type'],
          },
          {
            status: 201,
            media: 'application/json',
            schema: { type: 'string' },
            headers: { 'x-extra': { type: 'string' } },
            optionalHeaders: ['x-extra'],
          },
        ],
      },
    ],
  })
  const mock = testing.mockEndpoint(path, {
    method: 'get',
    response: { status: 200, body: 123, headers: { 'content-type': type } },
  })
  const response = await resolveEndpointMock([mock], new Request(origin + '/items/123'))
  expect(response?.headers.get('content-type')).toEqual(type)
  const noHeaders = testing.mockEndpoint(path, {
    method: 'get',
    response: { status: 201, body: 'ok' },
  })
  expect((await resolveEndpointMock([noHeaders], new Request(origin + '/items/123')))?.status).toBe(
    201,
  )
  await expect(
    testing.assertEndpointResponse(path, {
      method: 'get',
      response: Response.json(false, { headers: { 'content-type': type } }),
    }),
  ).rejects.toThrow(/response body/)
})

it('checks exported ULIDs and only considers own JSON properties', async () => {
  const route = { path: '/ids', method: 'get' }
  const files = generateWirePackage(
    { enabled: true, outputDir: 'out', packageName: 'example', include: [route] },
    [
      {
        ...route,
        definition: {
          responses: { 200: z.object({ id: z.ulid(), constructor: z.string().optional() }) },
        },
      },
    ],
  )
  const wire = JSON.parse(files['index.d.ts'].split('contract: ')[1]!) as WireContract
  const { assertEndpointResponse } = createEndpointTesting(wire)
  const check = (body: unknown) =>
    assertEndpointResponse(route.path, { method: route.method, response: Response.json(body) })
  const id = '01ARZ3NDEKTSV4RRFFQ69G5FAV'
  await check({ id })
  await check({ id, constructor: 'own' })
  await expect(check({ id, constructor: 1 })).rejects.toThrow(/constructor/)
  await expect(check({ id: 'not-a-ulid' })).rejects.toThrow(/Invalid response body/)
})

it('leaves form bodies untouched in bypass mode and rejects them in strict mode', async () => {
  const mock = {
    route: { ...contract.routes[0], method: 'post' },
    options: { body: { id: 'x' }, response: { status: 404, body: 'missing' } },
  }
  const form = new Request(origin + '/items/1', {
    method: 'POST',
    body: new URLSearchParams({ id: 'x' }),
  })
  expect(await resolveEndpointMock([mock], form, 'bypass')).toBeUndefined()
  await expect(resolveEndpointMock([mock], form, 'error')).rejects.toThrow(/Unmatched/)
  expect(await form.text()).toBe('id=x')
  const json = new Request(origin + '/items/1', {
    method: 'POST',
    headers: { 'content-type': 'application/vendor+json; charset=utf-8' },
    body: JSON.stringify({ id: 'x' }),
  })
  expect((await resolveEndpointMock([mock], json))?.status).toBe(404)
})
