import { describe, expect, it } from 'vitest'
import { collectNitroRouteHandlers } from '../src/nitro-route-handlers'

describe('collectNitroRouteHandlers', () => {
  it('combines scanned and explicitly configured handlers in Nitro order', () => {
    const scannedHandler = {
      handler: '/server/api/users.get.ts',
      route: '/api/users',
      method: 'get',
    }
    const configuredHandler = {
      handler: '/server/api/health.ts',
      route: '/api/health',
      method: 'get',
    }

    expect(
      collectNitroRouteHandlers({
        scannedHandlers: [scannedHandler],
        options: { handlers: [configuredHandler] },
      }),
    ).toEqual([scannedHandler, configuredHandler])
  })
})

it('only includes handlers active for the current Nitro mode or preset', () => {
  const scannedHandlers = [
    { handler: 'local', env: 'dev' },
    { handler: 'release', env: 'prod' },
    { handler: 'render', env: 'prerender' },
  ]
  const handlers = [
    { handler: 'preset', env: ['node-server', 'dev'] },
    { handler: 'all', env: [] },
  ]
  const active = (dev: boolean, preset: string) =>
    collectNitroRouteHandlers({ scannedHandlers, options: { handlers, dev, preset } }).map(
      (h) => h.handler,
    )
  expect(active(false, 'node-server')).toEqual(['release', 'preset', 'all'])
  expect(active(true, 'nitro-dev')).toEqual(['local', 'preset', 'all'])
  expect(active(false, 'nitro-prerender')).toEqual(['release', 'render', 'all'])
})
