import { mkdtemp, rm, readFile, writeFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { publishWirePackage } from '../src/codegen/publish-wire'
import type { SchemaValue } from '../src/runtime/external'
import { expect, expectTypeOf, it, vi } from 'vitest'
import { z } from 'zod'
import { generateWirePackage } from '../src/codegen/wire'
import { createExternalEndpointClient } from '../src/runtime/external'

const path = '/items/:id'
const route = {
  path,
  method: 'post',
  name: 'update',
  input: {
    params: {
      schema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
      required: true,
    },
    body: { schema: { type: 'boolean' }, required: true },
  },
  responses: [{ status: 200, headers: {}, media: 'application/json', schema: { type: 'boolean' } }],
  idempotency: { headerName: 'idempotency-key', required: true },
} as const
const contract = { format: 1, fingerprint: '1'.repeat(64), routes: [route] } as const
const baseURL = 'https://example.org/service/'
it('exports an allowlisted standalone wire package and strips private annotations', () => {
  const definition = {
    params: z.object({ id: z.string() }),
    responses: { 200: z.object({ date: z.date(), ok: z.boolean().describe('secret') }) },
  }
  const options = {
    enabled: true,
    include: [{ path, method: 'post' }],
    outputDir: 'out',
    packageName: 'example',
  }
  const sources = [
    { path, method: 'post', definition },
    { path: '/private', method: 'get', definition },
  ]
  const files = generateWirePackage(options, sources, {
    responses: { 503: z.object({ error: z.string() }) },
  })
  expect(files['index.d.ts']).toContain('date-time')
  expect(files['index.d.ts']).toContain('"status":503')
  expect(files['index.js']).not.toMatch(/secret|private|zod|import /)
  expect(() => generateWirePackage({ ...options, include: [] }, sources)).toThrow()
  expect(() => generateWirePackage(options, [{ path, method: 'post', definition: {} }])).toThrow(
    /explicit/,
  )
  expect(() =>
    generateWirePackage(options, [
      { path, method: 'post', definition: { responses: { 200: { media: 'text/plain' } } } },
    ]),
  ).toThrow(/JSON/)
})
it('isolates credentials and sends only once for await and raw', async () => {
  const fetch = vi.fn(async (_url: URL | RequestInfo, _init?: RequestInit) => Response.json(true))
  const create = (actor: string) =>
    createExternalEndpointClient({
      contract,
      baseURL,
      fetch,
      headers: async () => ({ authorization: actor }),
    })
  const client = create('A')
  const call = client.update({ params: { id: 'a b' }, body: true })
  expect(fetch).not.toHaveBeenCalled()
  const [result, raw] = await Promise.all([
    call,
    call.raw(),
    create('B')(path, { method: 'post', params: { id: 'b' }, body: true }),
  ])
  const value: boolean = result.body
  expect(value).toBe(true)
  expect(await raw.json()).toBe(true)
  expect(fetch).toHaveBeenCalledTimes(2)
  expect(
    fetch.mock.calls.map(([url]) => (url instanceof Request ? url.url : String(url))),
  ).toContain('https://example.org/service/items/a%20b')
  const headers = fetch.mock.calls.map(([, init]) => new Headers(init?.headers))
  expect(
    headers.map((h) => h.get('authorization')).sort((a, b) => String(a).localeCompare(String(b))),
  ).toEqual(['A', 'B'])
  expect(new Set(headers.map((h) => h.get('idempotency-key'))).size).toBe(2)
  expect(fetch.mock.calls[0]?.[1]).toMatchObject({ redirect: 'error', credentials: 'omit' })
})
it('rejects traversal, unknown formats and HTTP drift', async () => {
  const fetch = vi.fn(async () => new Response('html'))
  const client = createExternalEndpointClient({ contract, baseURL, fetch })
  for (const id of ['..', '../x', '%2e%2e', '\\'])
    await expect(Promise.resolve(client.update({ params: { id }, body: true }))).rejects.toThrow(
      /Unsafe/,
    )
  expect(fetch).not.toHaveBeenCalled()
  await expect(client.update({ params: { id: '1' }, body: true }).raw()).rejects.toThrow(
    /Content-Type/,
  )
  fetch.mockResolvedValueOnce(Response.json({}, { status: 500 }))
  await expect(client.update({ params: { id: '1' }, body: true }).raw()).rejects.toThrow(/status/)
  expect(() =>
    createExternalEndpointClient({ contract: { ...contract, format: 2 as never }, baseURL }),
  ).toThrow(/Unsupported/)
})

it('rejects a credential provider that sets the reserved key before dispatch', async () => {
  const fetch = vi.fn()
  const client = createExternalEndpointClient({
    contract: {
      ...contract,
      routes: [{ ...route, idempotency: { headerName: 'X-Key', required: true } }],
    },
    baseURL,
    fetch,
    headers: () => ({ 'x-KEY': 'override' }),
  })
  for (const idempotencyKey of ['explicit', true] as const)
    await expect(
      client.update({ params: { id: '1' }, body: true, idempotencyKey }).raw(),
    ).rejects.toThrow(/idempotencyKey/)
  expect(fetch).not.toHaveBeenCalled()
})

it('keeps JSON Schema type arrays precise', () => {
  expectTypeOf<SchemaValue<{ type: readonly ['string', 'null'] }>>().toEqualTypeOf<string | null>()
  expectTypeOf<
    SchemaValue<{ type: ['array', 'boolean']; items: { type: 'number' } }>
  >().toEqualTypeOf<number[] | boolean>()
})
const getRoute = { path: '/items', method: 'get' }
const exportOptions = {
  enabled: true,
  packageName: 'example',
  outputDir: 'out',
  include: [getRoute],
}
it('rejects nested queries at export time', () => {
  for (const q of [z.object({ x: z.string() }), z.array(z.array(z.number()))])
    expect(() =>
      generateWirePackage(exportOptions, [
        { ...getRoute, definition: { query: z.object({ q }), responses: { 200: z.boolean() } } },
      ]),
    ).toThrow(/flat/)
})

it('publishes complete generations and refuses to replace unrelated files', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ne-publish-'))
  const dir = join(root, 'generated')
  try {
    for (const schema of [z.boolean(), z.string()]) {
      const files = generateWirePackage(exportOptions, [
        { ...getRoute, definition: { responses: { 200: schema } } },
      ])
      await publishWirePackage(dir, files)
      for (const [file, text] of Object.entries(files))
        expect(await readFile(join(dir, file), 'utf8')).toBe(text)
    }
    const before = await readFile(join(dir, 'index.js'), 'utf8')
    const files = generateWirePackage(exportOptions, [
      { ...getRoute, definition: { responses: { 200: z.number() } } },
    ])
    await expect(
      publishWirePackage(dir, { ...files, 'package.json': null as never }),
    ).rejects.toThrow()
    expect(await readFile(join(dir, 'index.js'), 'utf8')).toBe(before)
    await writeFile(join(dir, 'mine'), 'keep')
    await expect(publishWirePackage(dir, files)).rejects.toThrow(/dedicated/)
    expect(await readFile(join(dir, 'mine'), 'utf8')).toBe('keep')
    expect(await readdir(root)).toEqual(['generated'])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it('dispatches the checked header snapshot and compares media types without parameters', async () => {
  const fetch = vi.fn(async (_url: URL | RequestInfo, _init?: RequestInit) =>
    Response.json(true, { headers: { 'content-type': 'application/json; charset=utf-8' } }),
  )
  const client = createExternalEndpointClient({
    baseURL,
    fetch,
    contract: {
      ...contract,
      routes: [
        {
          path: '/items',
          method: 'get',
          input: {
            headers: {
              required: true,
              schema: {
                type: 'object',
                properties: { 'x-actor': { type: 'string' } },
                required: ['x-actor'],
              },
            },
          },
          responses: [{ ...route.responses[0], media: 'Application/JSON; charset=utf-8' }],
        },
      ],
    },
  })
  const headers: Record<string, string> & { 'x-actor': string } = { 'x-actor': 'original' }
  const call = client('/items', { method: 'get', headers })
  headers['x-actor'] = 'later'
  headers['x-extra'] = 'undeclared'
  expect(() => client('/items', { method: 'get', headers })).toThrow(/Undeclared/)
  expect((await call).body).toBe(true)
  const sent = new Headers(fetch.mock.calls[0]?.[1]?.headers)
  expect(sent.get('x-actor')).toBe('original')
  expect(sent.has('x-extra')).toBe(false)
})
