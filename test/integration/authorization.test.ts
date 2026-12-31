import { createEndpointTesting } from '../../src/runtime/testing'
import { createExternalEndpointClient, type WireContract } from '../../src/runtime/external'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

if (process.env.NUXT_ENDPOINTS_E2E === '1') {
  const { fetch, setup, $fetch, url } = await import('@nuxt/test-utils/e2e')

  describe('authorization Nuxt integration', async () => {
    await setup({
      rootDir: fileURLToPath(new URL('../fixtures/authorization', import.meta.url)),
      server: true,
      port: 53497,
      setupTimeout: 120000,
    })

    it('streams named events after authorization and keeps HTTP failures as JSON', async () => {
      const post = (prompt: string, headers: Record<string, string> = {}) =>
        fetch('/api/progress', {
          method: 'POST',
          headers: { accept: 'text/event-stream', 'content-type': 'application/json', ...headers },
          body: JSON.stringify({ prompt }),
        })
      const ok = await post('こんにちは')
      expect(ok.status).toBe(200)
      expect(ok.headers.get('content-type')).toContain('text/event-stream')
      expect(await ok.text()).toBe(
        ': hello\n\nid: 1\nevent: delta\ndata: {"text":"こんにちは"}\n\nevent: done\ndata: true\n\n',
      )
      const busy = await post('')
      expect(busy.status).toBe(429)
      expect(await busy.json()).toEqual({ message: 'Slow down' })
      expect((await post('denied', { 'x-no-tenant': '1' })).status).toBe(409)
    })
    it('ends the HTTP response if the producer fails after sending an event', async () => {
      const signal = AbortSignal.timeout(3000)
      const response = await fetch('/api/progress', {
        method: 'POST',
        headers: { accept: 'text/event-stream', 'content-type': 'application/json' },
        body: JSON.stringify({ prompt: 'fail-after-start' }),
        signal,
      })
      expect(response.status).toBe(200)
      const reader = response.body!.getReader()
      const decoder = new TextDecoder()
      let received = ''
      try {
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          received += decoder.decode(value, { stream: true })
        }
      } catch {
        // A transport may reject the read when the socket closes abruptly.
      }
      expect(signal.aborted).toBe(false)
      expect(received).toContain('event: delta')
      expect(received).not.toContain('private producer failure')
      expect(received).not.toContain('event: done')
    })
    it('rejects unauthorized and cancelled MCP writes before mutation', async () => {
      const results = await $fetch('/api/mutate', { headers: { 'x-actor': 'owner' } })
      expect(results).toMatchObject([
        { isError: true, structuredContent: { status: 403 } },
        { isError: true, structuredContent: { status: 403 } },
        { isError: true, structuredContent: { error: 'Endpoint invocation failed' } },
        { isError: false, structuredContent: { status: 200, body: { id: 'allowed!', writes: 1 } } },
      ])
    })
    it('runs authorized internal calls through the same middleware and validators', async () => {
      await expect($fetch('/api/internal')).resolves.toEqual({
        valid: true,
        id: 1,
        statuses: [200, 403, 409, 400],
      })
    })
    it('exposes only selected MCP tools and keeps identity out of tool arguments', async () => {
      const result = await $fetch<{ list: { tools: unknown[] }; results: unknown[] }>('/api/tool')
      expect(result.list.tools).toHaveLength(1)
      expect(result.list.tools[0]).toMatchObject({
        name: 'read_resource',
        inputSchema: {
          properties: { body: { type: 'object', properties: { id: { type: 'number' } } } },
          additionalProperties: false,
        },
      })
      expect(result.results).toMatchObject([
        { isError: false, structuredContent: { status: 200, body: { id: 1 } } },
        { isError: true, structuredContent: { status: 409 } },
        { isError: true, structuredContent: { status: 403 } },
        { isError: true, structuredContent: { status: 400 } },
        { isError: true, structuredContent: { error: 'Invalid tool arguments' } },
        { isError: true, structuredContent: { error: 'Unknown tool' } },
      ])
    })

    it('preserves array query shape across internal and direct HTTP calls', async () => {
      await expect($fetch('/api/tag-probe')).resolves.toEqual(
        [[], ['red'], ['red', 'blue']].map((tag) => ({
          direct: tag,
          tool: { status: 200, body: { tag } },
        })),
      )
      await expect($fetch('/api/tags?tag=red&filter=x')).resolves.toEqual({
        tag: ['red'],
        filter: ['x'],
      })
      await expect($fetch('/api/tags')).resolves.toEqual({ tag: [] })
    })

    it('sends array queries through the exported contract to the real server', async () => {
      const file = new URL('../fixtures/authorization/.nuxt/contract/index.js', import.meta.url)
      const { contract } = (await import(/* @vite-ignore */ file.href)) as {
        contract: WireContract
      }
      const routes = contract.routes.filter(
        (r): r is typeof r & { path: '/api/tags'; method: 'get' } =>
          r.path === '/api/tags' && r.method === 'get',
      )
      const client = createExternalEndpointClient({
        contract: { ...contract, routes },
        baseURL: url('/'),
      })
      for (const tag of [[], ['red'], ['red', 'blue']]) {
        await expect(
          Promise.resolve(client('/api/tags', { method: 'get', query: { tag } })),
        ).resolves.toMatchObject({ status: 200, body: { tag } })
      }
    })

    it('round trips a JSON-only media map and a declared string response', async () => {
      await expect($fetch('/api/json-probe')).resolves.toEqual({
        text: 'hello "world"',
        status: 200,
      })
    })

    it.each([
      ['plain', 'text/plain'],
      ['event', 'application/vnd.example+json'],
      ['respond', 'application/json'],
    ])('sends matching headers and bytes for a string response (%s)', async (mode, type) => {
      const response = await fetch('/api/string-headers?mode=' + mode)
      const value = '東京 "test"'
      const body = type === 'text/plain' ? value : JSON.stringify(value)
      expect(response.status).toBe(200)
      expect(response.headers.get('content-type')?.split(';')[0]).toBe(type)
      if (mode !== 'plain')
        expect(response.headers.get('content-length')).toBe(
          String(new TextEncoder().encode(body).length),
        )
      expect(await response.text()).toBe(body)
    })

    it('checks the selected route before executing an internal request', async () => {
      const result = await $fetch<{ tool: unknown }>('/api/route-probe')
      expect(result).toMatchObject({
        allowed: { id: '東京 + Zürich' },
        conflicts: ['ENDPOINT_ROUTE_CONFLICT', 'ENDPOINT_ROUTE_CONFLICT'],
        executions: 0,
        tool: { isError: true, structuredContent: { code: 'ENDPOINT_ROUTE_CONFLICT' } },
      })
      expect(JSON.stringify(result.tool)).not.toMatch(/admin|lookup|42/)
      await expect($fetch('/api/lookup/admin/42')).resolves.toEqual({ other: true })
    })

    it('decodes path parameters after routing without turning an encoded slash into a separator', async () => {
      const id = '東京 + Zürich'
      await expect($fetch('/api/lookup/members/' + encodeURIComponent(id))).resolves.toEqual({ id })
      await expect($fetch('/api/lookup/members/a%2Fb')).resolves.toEqual({ id: 'a%2Fb' })
    })

    it('runs each method with its own authorization declaration', async () => {
      await expect($fetch('/api/resources')).resolves.toEqual({ ok: true })
      const post = (id: number) =>
        fetch('/api/resources', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ id }),
        })
      const file = new URL('../fixtures/authorization/.nuxt/contract/index.js', import.meta.url)
      const { contract } = (await import(/* @vite-ignore */ file.href)) as {
        contract: WireContract
      }
      const { testEndpoint } = createEndpointTesting(contract)
      const allowed = await testEndpoint('/api/resources', {
        method: 'post',
        expectedStatus: 200,
        request: () => post(1),
      })
      expect(allowed.status).toBe(200)
      await expect(allowed.json()).resolves.toEqual({ id: 1 })
      await testEndpoint('/api/resources', {
        method: 'post',
        expectedStatus: 403,
        request: () => post(2),
      })

      const missing = await fetch('/api/resources', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-no-tenant': '1' },
        body: JSON.stringify({ id: 1 }),
      })
      expect(missing.status).toBe(409)
      await expect(missing.json()).resolves.toEqual({ message: 'Missing tenant' })
      const schema = await $fetch('/_endpoints/schema')
      expect(schema).toMatchObject({
        paths: {
          '/api/resources': {
            get: { security: [], 'x-ne-authorization': 'public' },
            post: {
              'x-ne-authorization': 'resource:read',
              responses: { 403: expect.any(Object), 409: expect.any(Object) },
            },
          },
        },
      })
    })
  })
} else {
  describe.skip('authorization Nuxt integration', () => {
    it('runs with NUXT_ENDPOINTS_E2E=1', () => {})
  })
}
