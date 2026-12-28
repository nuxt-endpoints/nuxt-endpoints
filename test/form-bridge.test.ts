import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  app: { fetch: vi.fn() },
  getFormRoute: vi.fn(),
  getRuntimePathname: vi.fn(() => '/todos/new'),
  getRuntimeRequestHeaders: vi.fn(() => ({ accept: 'text/html' })),
  readRuntimeFormData: vi.fn(),
  runtimeRedirect: vi.fn(),
  continueRuntimeRendering: vi.fn(),
}))

vi.mock('../src/runtime/form-routes-state', () => ({ getFormRoute: mocks.getFormRoute }))
vi.mock('../src/runtime/platform', () => ({
  defineRuntimeMiddleware: (handler: unknown) => handler,
  getRuntimePathname: mocks.getRuntimePathname,
  getRuntimeRequestHeaders: mocks.getRuntimeRequestHeaders,
  readRuntimeFormData: mocks.readRuntimeFormData,
  runtimeRedirect: mocks.runtimeRedirect,
  continueRuntimeRendering: mocks.continueRuntimeRendering,
}))

const bridge = (await import('../src/runtime/form-bridge')).default as unknown as (
  event: { req: { method: string }; context: Record<string, unknown> },
  next: () => Promise<unknown>,
) => Promise<unknown>

describe('progressive form bridge', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.getFormRoute.mockReturnValue({
      app: mocks.app,
      route: { target: '/api/todos', method: 'post', enctype: 'application/x-www-form-urlencoded' },
    })
  })

  it('preserves repeated URL-encoded fields during internal dispatch', async () => {
    const form = new FormData()
    form.append('tag', 'one')
    form.append('tag', 'two')
    mocks.readRuntimeFormData.mockResolvedValue(form)
    mocks.app.fetch.mockResolvedValue(
      new Response(JSON.stringify({ id: 1 }), {
        status: 201,
        headers: { 'content-type': 'application/json' },
      }),
    )

    const event = { req: { method: 'POST' }, context: {} }
    await bridge(event, async () => undefined)

    const request = mocks.app.fetch.mock.calls[0]![0] as Request
    expect(new URL(request.url).pathname).toBe('/api/todos')
    expect(request.method).toBe('POST')
    expect(await request.text()).toBe('tag=one&tag=two')
    expect(mocks.runtimeRedirect).toHaveBeenCalledWith(event, '/todos/new', 303)
  })

  it('hands a failed endpoint status to the platform continuation', async () => {
    const form = new FormData()
    form.set('title', '')
    mocks.readRuntimeFormData.mockResolvedValue(form)
    mocks.app.fetch.mockResolvedValue(
      new Response(
        JSON.stringify({
          data: { body: [{ path: ['title'], message: 'Required', code: 'required' }] },
        }),
        { status: 400, headers: { 'content-type': 'application/json' } },
      ),
    )
    const continued = { rendered: true }
    mocks.continueRuntimeRendering.mockResolvedValue(continued)
    const next = vi.fn(async () => continued)
    const event = { req: { method: 'POST' }, context: {} }

    await expect(bridge(event, next)).resolves.toBe(continued)
    expect(mocks.continueRuntimeRendering).toHaveBeenCalledWith(event, next, 400)
    expect(event.context).toMatchObject({
      __nuxtEndpointsForm: {
        route: { method: 'post', path: '/api/todos' },
        status: 400,
        values: { title: '' },
      },
    })
  })
})
