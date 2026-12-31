import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

if (process.env.NUXT_ENDPOINTS_E2E === '1') {
  const { setup, url } = await import('@nuxt/test-utils/e2e')
  describe('internal requests below the application base URL', async () => {
    // The main authorization suite writes to this fixture's contract directory in parallel.
    const nuxtConfig = {
      app: { baseURL: '/shop/' },
      endpoints: { contractExport: { enabled: false } },
    }
    await setup({
      rootDir: fileURLToPath(new URL('../fixtures/authorization', import.meta.url)),
      nuxtConfig,
      server: true,
      port: 54832,
      setupTimeout: 120000,
    })
    it('mounts the request without changing its route identity', async () => {
      const res = await fetch(new URL('/shop/api/internal', url('/')))
      expect(res.status).toBe(200)
      expect(await res.json()).toMatchObject({ statuses: [200, 403, 409, 400] })
    })
    it('preserves encoded parameters and blocks conflicting routes', async () => {
      const res = await fetch(new URL('/shop/api/route-probe', url('/')))
      expect(await res.json()).toMatchObject({
        allowed: { id: '東京 + Zürich' },
        conflicts: ['ENDPOINT_ROUTE_CONFLICT', 'ENDPOINT_ROUTE_CONFLICT'],
        tool: { isError: true, structuredContent: { code: 'ENDPOINT_ROUTE_CONFLICT' } },
        executions: 0,
      })
    })
  })
} else {
  it.skip('internal requests below the application base URL', () => {})
}
