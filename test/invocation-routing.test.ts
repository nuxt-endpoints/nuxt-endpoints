import { expect, it, vi } from 'vitest'
import { createInvocationFetch, verifyInvocation } from '../src/runtime/platform/invocation'
import type { RuntimeEvent } from '../src/runtime/platform/handler'

const method = 'get'
const path = '/api/items/:id'
const target = { method, path }

it('uses H3 precedence for intersecting routes, catch-alls and method fallback', async () => {
  const localFetch = vi.fn(async () => Response.json({ ok: true }))
  const dispatch = createInvocationFetch({ localFetch }, [
    { route: path, method },
    { route: '/api/:group/1', method },
    { route: '/api/items/only-post', method: 'post' },
    { route: '/api/items/a b', method },
    { route: '/api/**' },
    { route: '/api/files/:group/:id/:part', method },
    { route: '/api/files/admin/**', method },
  ])
  await dispatch(target, '/api/items/1?q=2', {})
  await dispatch(target, '/api/items/%E3%81%82', {})
  for (const url of ['/api/items/only-post', '/api/items/a%20b']) {
    await expect(dispatch(target, url, {})).rejects.toMatchObject({
      code: 'ENDPOINT_ROUTE_CONFLICT',
    })
  }
  await expect(
    dispatch({ method, path: '/api/files/:group/:id/:part' }, '/api/files/admin/1/2', {}),
  ).rejects.toThrow('/api/files/admin/**')
  expect(localFetch).toHaveBeenCalledTimes(2)
})

it('checks the Nitro 3 match on the individual request and leaves ordinary requests alone', async () => {
  const next = vi.fn(async () => Response.json({ ok: true }))
  const dispatch = createInvocationFetch(
    {
      async fetch(request) {
        const context = Reflect.get(request, 'context')
        const route = new URL(request.url).pathname.endsWith('/a%20b') ? '/api/items/a%20b' : path
        context.matchedRoute = { route, method }
        return (await verifyInvocation(
          { context, method: 'GET' } as RuntimeEvent,
          next,
        )) as Response
      },
    },
    [],
  )
  await Promise.all([
    expect(dispatch(target, '/api/items/3', {})).resolves.toHaveProperty('ok', true),
    expect(dispatch(target, '/api/items/a%20b', {})).rejects.toMatchObject({
      code: 'ENDPOINT_ROUTE_CONFLICT',
    }),
    expect(dispatch({ path, method: 'post' }, '/api/items/3', {})).rejects.toThrow(),
  ])
  await verifyInvocation({ context: {} } as RuntimeEvent, next)
  expect(next).toHaveBeenCalledTimes(2)
})

it('prevents forwarding before route middleware runs', async () => {
  const fetch = vi.fn(async () => Response.json({}))
  const dispatch = createInvocationFetch({ fetch }, [], ['/api/items/admin/**'])
  await expect(dispatch(target, '/api/items/admin/42', {})).rejects.toMatchObject({
    code: 'ENDPOINT_ROUTE_CONFLICT',
  })
  expect(fetch).not.toHaveBeenCalled()
})

it('rejects indistinguishable registrations without invoking either handler', async () => {
  const localFetch = vi.fn(async () => Response.json({}))
  const dispatch = createInvocationFetch({ localFetch }, [{ route: path }, { route: path, method }])
  await expect(dispatch(target, '/api/items/42', {})).rejects.toMatchObject({
    code: 'ENDPOINT_ROUTE_CONFLICT',
  })
  expect(localFetch).not.toHaveBeenCalled()
})

it('rejects unparsed bytes and mixed body maps before dispatch', async () => {
  const { jsonBodySchema } = await import('../src/runtime/server')
  expect(() => jsonBodySchema({ 'application/json': true })).toThrow(/Only JSON/)
  expect(() => jsonBodySchema({ 'application/json': true, 'text/plain': true })).toThrow(
    /Only JSON/,
  )
})
