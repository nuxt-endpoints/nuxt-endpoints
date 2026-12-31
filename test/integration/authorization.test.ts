import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

if (process.env.NUXT_ENDPOINTS_E2E === '1') {
  const { fetch, setup, $fetch } = await import('@nuxt/test-utils/e2e')

  describe('authorization Nuxt integration', async () => {
    await setup({
      rootDir: fileURLToPath(new URL('../fixtures/authorization', import.meta.url)),
      server: true,
      port: 53497,
      setupTimeout: 120000,
    })

    it('runs authorized internal calls through the same middleware and validators', async () => {
      await expect($fetch('/api/internal')).resolves.toEqual({
        valid: true,
        id: 1,
        statuses: [200, 403, 409, 400],
      })
    })

    it('preserves array query shape across internal and direct HTTP calls', async () => {
      await expect($fetch('/api/tag-probe')).resolves.toEqual([[], ['red'], ['red', 'blue']])
      await expect($fetch('/api/tags?tag=red&filter=x')).resolves.toEqual({
        tag: ['red'],
        filter: ['x'],
      })
      await expect($fetch('/api/tags')).resolves.toEqual({ tag: [] })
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
      await expect($fetch('/api/route-probe')).resolves.toEqual({
        allowed: { id: '東京 + Zürich' },
        conflicts: ['ENDPOINT_ROUTE_CONFLICT', 'ENDPOINT_ROUTE_CONFLICT'],
        executions: 0,
      })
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
      const allowed = await post(1)
      expect(allowed.status).toBe(200)
      await expect(allowed.json()).resolves.toEqual({ id: 1 })
      expect((await post(2)).status).toBe(403)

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
