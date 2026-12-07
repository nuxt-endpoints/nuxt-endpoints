import { createApp, createError, eventHandler, toWebHandler } from 'h3'
import type { EventHandler } from 'h3'
import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import {
  createMemoryIdempotencyStorage,
  createOpenApiDocument,
  createResponse,
  createTestApproval,
  definePolicy,
  defineEndpointMiddleware,
  defineEndpoint,
  allow,
  deny,
} from '../src/runtime'
import type { Approval, EndpointDefinition } from '../src/runtime'
import type { EndpointEventHandler } from '../src/runtime/endpoint'
import type { EndpointRuntime } from '../src/runtime/endpoint-runtime'

type RuntimeHandler = EndpointEventHandler<EndpointDefinition>

function serve(handler: EventHandler) {
  const app = createApp()
  app.use(
    eventHandler((event) => {
      const token = event.node.req.headers.authorization
      event.context.subject =
        token === 'test-alice' ? 'alice' : token === 'test-bob' ? 'bob' : undefined
    }),
  )
  app.use('/allocation', handler)
  const fetch = toWebHandler(app)
  return (init?: RequestInit) => fetch(new Request('http://test/allocation', init))
}

const allocation = z.object({ owner: z.string(), hours: z.number() })
type Allocation = z.infer<typeof allocation>

const allocationPolicy = definePolicy<Allocation>()({
  id: 'allocation:update',
  approve({ event, input: draft }) {
    return event.context.subject === draft.owner ? { allow: true, value: draft } : { allow: false }
  },
})

function saveAllocation(approval: Approval<'allocation:update', Allocation>) {
  return approval.payload
}

describe('endpoint authorization', () => {
  it('resolves shared dependencies once per request across guard, approval and handler', async () => {
    const load = vi.fn((event: Parameters<EventHandler>[0]) => event.node.req.headers.authorization)
    const subject = defineEndpointMiddleware({ provide: load })
    const member = defineEndpointMiddleware({
      requires: { subject },
      provide: (_, { subject }) => subject?.toUpperCase(),
    })
    const policy = definePolicy({
      id: 'profile:read',
      requires: { member },
      guard: ({ context }) => Boolean(context.member),
      approve: ({ context }) => allow(context.member),
    })
    const app = createApp()
    app.use(member)
    app.use(subject)
    app.use(
      defineEndpoint({
        authorization: policy,
        provide: { member },
        async handler({ endpointContext, authorize, respond }) {
          const approval = await authorize()
          return respond(
            200,
            { member: endpointContext.member, approved: approval.payload },
            { approval },
          )
        },
      }),
    )
    const fetch = toWebHandler(app)
    const responses = await Promise.all(
      ['alice', 'bob'].map((authorization) =>
        fetch(new Request('http://test/', { headers: { authorization } })),
      ),
    )
    expect(await Promise.all(responses.map((r) => r.json()))).toEqual([
      { member: 'ALICE', approved: 'ALICE' },
      { member: 'BOB', approved: 'BOB' },
    ])
    expect(load).toHaveBeenCalledTimes(2)
  })

  it('skips handler-only providers on guard denial and checks provider failures before continuing', async () => {
    const app = createApp()
    const load = vi.fn()
    const status = defineEndpointMiddleware({
      responses: {
        409: z.object({ message: z.string() }),
        404: z.string(),
        422: z.string().transform(() => {
          throw createError({ statusCode: 418 })
        }),
      },
      provide(event, _, fail) {
        load()
        if (event.node.req.headers['x-text']) return fail(404, 'false')
        if (event.node.req.headers['x-throws']) return fail(422, 'bad')
        if (event.node.req.headers['x-invalid']) return fail(409, { message: 0 } as never)
        return fail(409, { message: 'No active tenant' })
      },
    })
    const dependent = vi.fn(() => 'unused')
    const tenant = defineEndpointMiddleware({ requires: { status }, provide: dependent })
    const handler = vi.fn(() => {
      throw new Error('unreachable')
    })
    app.use(
      eventHandler((event) => {
        event.node.res.setHeader('Vary', 'Accept-Language, accept')
      }),
    )
    app.use(status)
    app.use(tenant)
    app.use(
      defineEndpoint({
        authorization: definePolicy({
          id: 'tenant:access',
          guard: ({ event }) => Boolean(event.node.req.headers.authorization),
        }),
        provide: { tenant },
        responses: { 200: { media: ['text/csv', 'application/json'] } },
        handler,
      }),
    )
    const fetch = toWebHandler(app)
    const request = (headers: Record<string, string>) =>
      fetch(new Request('http://test/', { headers }))
    expect((await request({})).status).toBe(403)
    expect(load).not.toHaveBeenCalled()
    const missing = await request({ authorization: 'alice' })
    expect(missing.status).toBe(409)
    expect(missing.headers.get('vary')?.toLowerCase().split(/,\s*/).sort()).toEqual([
      'accept',
      'accept-language',
    ])
    const text = await request({ authorization: 'alice', 'x-text': '1' })
    expect(text.status).toBe(404)
    expect(await text.json()).toBe('false')
    expect((await request({ authorization: 'alice', 'x-throws': '1' })).status).toBe(500)
    expect(await missing.json()).toEqual({ message: 'No active tenant' })
    expect((await request({ authorization: 'alice', 'x-invalid': '1' })).status).toBe(500)
    expect(dependent).not.toHaveBeenCalled()
    expect(handler).not.toHaveBeenCalled()
  })

  it('rejects missing registrations and incompatible failures', async () => {
    const tenant = defineEndpointMiddleware({ responses: { 404: z.string() }, provide: () => 1 })
    const handler = vi.fn(() => true)
    const route = defineEndpoint({ provide: { tenant }, handler })
    expect((await serve(route)()).status).toBe(500)
    expect(handler).not.toHaveBeenCalled()
    expect(() =>
      defineEndpoint({
        provide: { tenant },
        responses: { 404: z.number() },
        handler: () => {
          throw new Error()
        },
      }),
    ).toThrow(/Conflicting middleware/)
  })

  it('sends an approved 204 with no body and preserves its headers', async () => {
    const fetch = serve(
      defineEndpoint({
        authorization: allocationPolicy,
        responses: { 204: z.undefined() },
        async handler({ authorize, respond }) {
          const approval = await authorize({ owner: 'alice', hours: 1 })
          return respond(204, undefined, { approval, headers: { etag: '"v1"' } })
        },
      }),
    )
    const response = await fetch({ headers: { authorization: 'test-alice' } })
    expect(response.status).toBe(204)
    expect(response.headers.get('etag')).toBe('"v1"')
    expect(await response.text()).toBe('')
  })

  it('treats approval in an error body as application data', async () => {
    const fetch = serve(
      defineEndpoint({
        authorization: allocationPolicy,
        responses: { 404: z.object({ approval: z.string() }) },
        handler: ({ respond }) => respond(404, { approval: 'pending' }),
      }),
    )
    const response = await fetch()
    expect(response.status).toBe(404)
    await expect(response.json()).resolves.toEqual({ approval: 'pending' })
  })

  it('waives approval only for the annotated redirect status', async () => {
    const route = defineEndpoint({
      authorization: allocationPolicy,
      responses: { 200: z.null(), 302: z.null(), 303: { body: z.null(), approval: 'optional' } },
      handler({ respond, node }) {
        const target = node.req.headers['x-test-mode']
        if (target === '302') return createResponse(302, null) as never
        if (target === '200') return createResponse(200, null) as never
        return respond(303, null, {
          headers: { location: '/' + encodeURIComponent(String(target)) },
        })
      },
    })
    const fetch = serve(route)
    for (const target of ['login', 'projects']) {
      const response = await fetch({ headers: { 'x-test-mode': target } })
      expect(response.status).toBe(303)
      expect(response.headers.get('location')).toBe('/' + target)
    }
    for (const target of ['200', '302']) {
      expect((await fetch({ headers: { 'x-test-mode': target } })).status).toBe(500)
    }
  })

  it('rejects misplaced approval declarations during route construction', () => {
    const optional = { body: z.null(), approval: 'optional' }
    for (const [authorization, status] of [
      ['public', 303],
      [allocationPolicy, 200],
      [allocationPolicy, 304],
    ] as const) {
      expect(() =>
        defineEndpoint({
          authorization,
          responses: { [status]: optional },
          handler: () => null,
        } as never),
      ).toThrow(/approval can only/)
    }
  })

  it('runs the guard, then evaluates approval once inside the transaction', async () => {
    const steps: string[] = []
    const policy = definePolicy<{ current: Allocation; hours: number }>()({
      id: 'allocation:update',
      guard({ event }) {
        steps.push('guard')
        return event.context.subject === 'alice'
      },
      approve({ event, input: { current, hours } }) {
        steps.push('approve')
        return current.owner === event.context.subject
          ? allow({ owner: current.owner, hours })
          : deny()
      },
    })
    const fetch = serve(
      defineEndpoint({
        authorization: policy,
        validate: { body: z.object({ hours: z.number(), owner: z.string() }) },
        responses: { 200: allocation },
        async handler({ validated, authorize, respond }) {
          steps.push('prepare')
          async function transaction<T>(action: () => Promise<T>): Promise<T> {
            steps.push('begin')
            try {
              return await action()
            } finally {
              steps.push('end')
            }
          }
          return transaction(async () => {
            const current = { owner: validated.body.owner, hours: 1 }
            steps.push('lock')
            const approval = await authorize({ current, hours: validated.body.hours })
            const saved = saveAllocation(approval)
            steps.push('save')
            return respond(200, saved, { approval })
          })
        },
      }),
    )

    const request = (token: string, owner: string) =>
      fetch({
        method: 'POST',
        headers: { authorization: token, 'content-type': 'application/json' },
        body: JSON.stringify({ owner, hours: 4 }),
      })

    expect((await request('test-bob', 'alice')).status).toBe(403)
    expect(steps.splice(0)).toEqual(['guard'])
    expect((await request('test-alice', 'bob')).status).toBe(403)
    expect(steps.splice(0)).toEqual(['guard', 'prepare', 'begin', 'lock', 'approve', 'end'])
    const response = await request('test-alice', 'alice')
    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({ owner: 'alice', hours: 4 })
    expect(steps).toEqual(['guard', 'prepare', 'begin', 'lock', 'approve', 'save', 'end'])
  })

  it('rejects approvals and responses from earlier requests, lookalikes and test approvals', async () => {
    const draft = { owner: 'alice', hours: 5 }
    const detached = createTestApproval(allocationPolicy, draft)
    expect(saveAllocation(detached)).toEqual(draft)

    let previous: typeof detached
    let previousResponse: unknown
    const fetch = serve(
      defineEndpoint({
        authorization: allocationPolicy,
        responses: { 200: allocation },
        async handler({ authorize, respond, node }) {
          const mode = node.req.headers['x-test-mode']
          if (mode === 'old-response') return previousResponse as never
          if (mode === 'old') return respond(200, draft, { approval: previous })
          if (mode === 'detached') return respond(200, draft, { approval: detached })
          if (mode === 'forged')
            return respond(200, draft, { approval: { payload: draft } as typeof detached })
          const approval = await authorize(draft)
          previous = approval
          const response = respond(200, draft, { approval })
          previousResponse = response
          return response
        },
      }),
    )
    expect((await fetch({ headers: { authorization: 'test-alice' } })).status).toBe(200)
    // Replay each attempt through the same handler instance and a new H3 event.
    for (const mode of ['old', 'old-response', 'detached', 'forged']) {
      expect(
        (await fetch({ headers: { authorization: 'test-alice', 'x-test-mode': mode } })).status,
      ).toBe(500)
    }
  })

  it('rejects unapproved values at runtime and allows declared errors', async () => {
    const fetch = serve(
      defineEndpoint({
        authorization: allocationPolicy,
        responses: { 200: allocation, 404: z.object({ message: z.string() }) },
        handler(event) {
          const mode = event.node.req.headers['x-test-mode']
          if (mode === 'thrown-success')
            throw createError({ statusCode: 200, data: { leaked: true } })
          if (mode === 'invalid-status') return event.respond(600 as never, {} as never)
          if (mode === 'raw') return new Response('raw success') as never
          if (mode === 'raw-error-body')
            return createResponse(404, new Response('raw success')) as never
          if (mode === 'unwrapped') return { owner: 'alice', hours: 1 } as never
          if (mode === 'status') return createResponse(200, { owner: 'alice', hours: 1 }) as never
          if (mode === 'missing') return event.respond(404, { message: 'Missing' })
          return undefined as never
        },
      }),
    )
    for (const mode of [
      'raw',
      'raw-error-body',
      'invalid-status',
      'unwrapped',
      'status',
      'empty',
      'thrown-success',
    ]) {
      const response = await fetch({ headers: { 'x-test-mode': mode } })
      expect(response.status).toBe(500)
      if (mode === 'invalid-status' || mode === 'raw-error-body') {
        const message = mode === 'invalid-status' ? /status must be an integer/ : /response bodies/
        await expect(response.json()).resolves.toMatchObject({
          data: { message: expect.stringMatching(message) },
        })
      }
    }
    const missing = await fetch({ headers: { 'x-test-mode': 'missing' } })
    expect(missing.status).toBe(404)
    await expect(missing.json()).resolves.toEqual({ message: 'Missing' })
  })

  it('does not let a runtime wrapper return an unapproved success', async () => {
    const route = defineEndpoint({
      authorization: allocationPolicy,
      handler: () => createResponse(404, { message: 'Missing' }),
    })
    const runtime = route as unknown as RuntimeHandler
    runtime.__set_endpoint_runtime__({
      wrapHandler: async () => ({ status: 200, body: { leaked: true }, explicitStatus: true }),
    })
    expect((await serve(route)()).status).toBe(500)
  })

  it('keeps earlier idempotency claims from replaying or rerunning after authorization is added', async () => {
    const storage = createMemoryIdempotencyStorage()
    const runtime: EndpointRuntime = {
      idempotency: {
        authorization: 'middleware',
        scope: ({ event }) => event.context.subject,
        storage: () => storage,
      },
    }
    const validate = { body: z.object({ hours: z.number() }) }
    const legacy = defineEndpoint({ idempotency: true, validate, handler: () => ({ saved: true }) })
    const policy = definePolicy({
      id: 'allocation:write',
      guard: ({ event }) => Boolean(event.context.subject),
    })
    const handler = vi.fn(() => ({ saved: true }))
    const protectedRoute = defineEndpoint({
      idempotency: true,
      validate,
      authorization: policy,
      handler,
    })
    for (const route of [legacy, protectedRoute]) {
      const endpoint = route as unknown as RuntimeHandler
      endpoint.__set_endpoint_route__({ method: 'post', routeTemplate: '/allocation' })
      endpoint.__set_endpoint_runtime__(runtime)
    }

    const init = {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'idempotency-key': 'update',
        authorization: 'test-alice',
      },
      body: JSON.stringify({ hours: 8 }),
    }
    expect((await serve(legacy)(init)).status).toBe(200)
    const conflict = await serve(protectedRoute)(init)
    expect(conflict.status).toBe(422)
    expect(handler).not.toHaveBeenCalled()

    const fresh = { ...init, headers: { ...init.headers, 'idempotency-key': 'fresh' } }
    const fetch = serve(protectedRoute)
    expect((await fetch(fresh)).status).toBe(200)
    const replayAuthorization = vi.fn(() => false)
    const guarded = protectedRoute as unknown as RuntimeHandler
    guarded.__set_endpoint_runtime__(runtime, { idempotency: { replayAuthorization } })
    expect((await fetch(fresh)).status).toBe(403)
    expect(replayAuthorization).toHaveBeenCalledOnce()
    expect(handler).toHaveBeenCalledOnce()
  })

  it('checks the current caller before replay and isolates idempotency keys by subject', async () => {
    const allowed = new Set(['alice', 'bob'])
    const storage = createMemoryIdempotencyStorage()
    const claim = vi.spyOn(storage, 'claim')
    const evaluate = vi.fn((draft: Allocation) => allow(draft))
    const policy = definePolicy<Allocation>()({
      id: 'allocation:update',
      guard: ({ event }) => allowed.has(event.context.subject),
      approve: ({ input }) => evaluate(input),
    })
    const route = defineEndpoint({
      authorization: policy,
      idempotency: true,
      validate: { body: z.object({ hours: z.number() }) },
      responses: { 200: allocation },
      async handler({ context, validated, authorize, respond }) {
        const approval = await authorize({ ...validated.body, owner: context.subject })
        return respond(200, saveAllocation(approval), { approval })
      },
    })
    const handler = route as unknown as RuntimeHandler
    handler.__set_endpoint_route__({ method: 'post', routeTemplate: '/allocation' })
    const runtime: EndpointRuntime = {
      idempotency: {
        authorization: 'middleware',
        scope: ({ event }) => event.context.subject,
        storage: () => storage,
      },
    }
    handler.__set_endpoint_runtime__(runtime)
    const fetch = serve(route)
    const request = (subject: string) =>
      fetch({
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'idempotency-key': 'update',
          authorization: 'test-' + subject,
        },
        body: JSON.stringify({ hours: 8 }),
      })
    const alice = await request('alice')
    expect(alice.status).toBe(200)
    await expect(alice.json()).resolves.toEqual({ owner: 'alice', hours: 8 })
    expect((await request('alice')).status).toBe(403)
    expect(evaluate).toHaveBeenCalledTimes(1)
    expect(claim).toHaveBeenCalledTimes(2)

    const reauthorize = vi.fn(() => false)
    handler.__set_endpoint_runtime__(runtime, { idempotency: { replayAuthorization: reauthorize } })
    expect((await request('alice')).status).toBe(403)
    expect(reauthorize).toHaveBeenCalledOnce()
    expect(evaluate).toHaveBeenCalledTimes(1)

    reauthorize.mockReturnValue(true)
    const replay = await request('alice')
    expect(replay.status).toBe(200)
    await expect(replay.json()).resolves.toEqual({ owner: 'alice', hours: 8 })
    expect(evaluate).toHaveBeenCalledTimes(1)

    allowed.delete('alice')
    claim.mockClear()
    reauthorize.mockClear()
    expect((await request('alice')).status).toBe(403)
    expect(claim).not.toHaveBeenCalled()
    expect(reauthorize).not.toHaveBeenCalled()

    handler.__set_endpoint_runtime__(runtime, { idempotency: { replayAuthorization: 'allow' } })
    const bob = await request('bob')
    expect(bob.status).toBe(200)
    await expect(bob.json()).resolves.toEqual({ owner: 'bob', hours: 8 })
    expect(evaluate).toHaveBeenCalledTimes(2)
    const bobReplay = await request('bob')
    expect(bobReplay.status).toBe(200)
    await expect(bobReplay.json()).resolves.toEqual({ owner: 'bob', hours: 8 })
    expect(evaluate).toHaveBeenCalledTimes(2)

    claim.mockClear()
    handler.__set_endpoint_runtime__({
      idempotency: { ...runtime.idempotency!, scope: 'global' },
    })
    expect((await request('bob')).status).toBe(500)
    expect(claim).not.toHaveBeenCalled()
  })
})

describe('authorization OpenAPI output', () => {
  it('preserves AND, OR, error schemas and public overrides', () => {
    const policy = definePolicy({
      id: 'allocation:update',
      openApi: {
        description: 'Open allocations only.',
        http: {
          securitySchemes: {
            oauth: {
              type: 'oauth2',
              flows: { clientCredentials: { tokenUrl: '/token', scopes: {} } },
            },
            key: { type: 'apiKey', in: 'header', name: 'X-Key' },
          },
          security: [
            { oauth: ['write', 'allocation'], tenant: [] },
            { oauth: ['write'], admin: [] },
            { key: [], oauth: ['allocation'], tenant: [] },
            { key: [], admin: [] },
          ],
        },
      },
      guard: () => true,
      approve: () => allow({ privateInternalEvidence: true }),
    })
    const routes = [
      {
        path: '/allocation',
        method: 'post',
        definition: {
          description: 'Update an allocation.',
          authorization: policy,
          responses: {
            200: allocation,
            403: {
              description: 'Custom forbidden response.',
              body: z.object({ message: z.string() }),
            },
          },
        },
      },
      {
        path: '/inherited',
        method: 'get',
        definition: {
          authorization: definePolicy({
            id: 'check',
            guard: () => true,
            openApi: { http: { security: [] } },
          }),
        },
      },
      { path: '/status', method: 'get', definition: { authorization: 'public' as const } },
    ]
    const document = createOpenApiDocument(routes, {
      authorizationExtension: true,
      document: {
        security: [{ key: [] }],
        components: {
          securitySchemes: {
            tenant: { type: 'apiKey', in: 'header', name: 'X-Tenant' },
            admin: { type: 'http', scheme: 'bearer' },
          },
        },
      },
    })
    const operation = document.paths['/allocation']!.post!
    expect(operation.security).toEqual([
      { oauth: ['write', 'allocation'], tenant: [] },
      { oauth: ['write'], admin: [] },
      { key: [], oauth: ['allocation'], tenant: [] },
      { key: [], admin: [] },
    ])
    expect(Object.keys(document.components!.securitySchemes!).sort()).toEqual([
      'admin',
      'key',
      'oauth',
      'tenant',
    ])
    expect(operation.description).toBe('Update an allocation.\n\nOpen allocations only.')
    const denial = operation.responses['403']!
    expect(denial.description).toBe('Custom forbidden response.\n\nOpen allocations only.')
    expect(denial.content['application/json']!.schema).toMatchObject({
      anyOf: [
        expect.objectContaining({ properties: { message: { type: 'string' } } }),
        expect.any(Object),
      ],
    })
    expect(operation['x-ne-authorization']).toEqual('allocation:update')
    expect(document.paths['/inherited']!.get).not.toHaveProperty('security')
    expect(document.paths['/status']!.get).toMatchObject({
      security: [],
      'x-ne-authorization': 'public',
    })
    expect(JSON.stringify(document)).not.toMatch(/approval|privateInternalEvidence/)
    expect(createOpenApiDocument(routes).paths['/allocation']!.post).not.toHaveProperty(
      'x-ne-authorization',
    )
  })
})
