import { expectTypeOf } from 'vitest'
import { z } from 'zod'
import {
  createResponse,
  createTestApproval,
  definePolicy,
  defineEndpointMiddleware,
  allow,
  defineEndpoint,
} from '../../src/runtime'
import type { Approval } from '../../src/runtime'

const staffId = defineEndpointMiddleware({ provide: () => 1 as number })
const entry = definePolicy({
  id: 'allocation:write',
  requires: { staffId },
  guard: ({ context }) => context.staffId > 0,
})
const policy = definePolicy<{ hours: number }>()({
  id: 'allocation:update',
  requires: { staffId },
  guard: ({ context }) => context.staffId > 0,
  approve({ context, input }) {
    expectTypeOf(context.staffId).toEqualTypeOf<number>()
    return allow({ staffId: context.staffId, hours: input.hours })
  },
})
const read = definePolicy<{ staffId: number; hours: number }>()({
  id: 'allocation:read',
  approve: ({ input }) => allow(input),
})
const validate = { body: z.object({ hours: z.coerce.number() }) }
const responses = {
  200: z.object({ hours: z.number() }),
  404: z.object({ message: z.string() }),
}

const legacy = defineEndpoint({
  validate,
  responses,
  handler: ({ validated }) => validated.body,
})
expectTypeOf<Awaited<ReturnType<typeof legacy>>>().toEqualTypeOf<{ hours: number }>()

const publicEndpoint = defineEndpoint({
  authorization: 'public',
  validate,
  responses,
  handler: ({ validated, respond }) => respond(200, validated.body),
})
expectTypeOf<Awaited<ReturnType<typeof publicEndpoint>>>().toEqualTypeOf<{ hours: number }>()

const guardOnly = defineEndpoint({
  authorization: entry,
  provide: { staffId },
  validate,
  responses,
  handler({ endpointContext, validated }) {
    expectTypeOf(endpointContext).toEqualTypeOf<{ readonly staffId: number }>()
    return validated.body
  },
})
expectTypeOf<Awaited<ReturnType<typeof guardOnly>>>().toEqualTypeOf<{ hours: number }>()

const both = defineEndpoint({
  validate,
  responses,
  authorization: policy,
  async handler({ validated, authorize, respond }) {
    expectTypeOf(validated.body).toEqualTypeOf<{ hours: number }>()
    if (!validated.body.hours) return respond(404, { message: 'Missing' })
    const approval = await authorize(validated.body)
    // @ts-expect-error the responder requires a status as its first argument
    respond(validated.body, { approval })
    expectTypeOf(approval).toEqualTypeOf<
      Approval<'allocation:update', { staffId: number; hours: number }>
    >()
    // @ts-expect-error the policy input comes from the explicit declaration
    await authorize({ hours: 'not validated' })
    // @ts-expect-error success requires approval
    respond(validated.body)
    // @ts-expect-error the status form also requires approval
    respond(200, validated.body)
    // @ts-expect-error a structurally identical payload from another policy is insufficient
    respond(200, validated.body, { approval: createTestApproval(read, { staffId: 1, hours: 2 }) })
    // @ts-expect-error the success schema still constrains the body
    respond(200, { hours: 'invalid' }, { approval })
    // @ts-expect-error the error schema still constrains the body
    respond(404, { message: 404 })
    return respond(200, validated.body, { approval })
  },
})
expectTypeOf<Awaited<ReturnType<typeof both>>>().toEqualTypeOf<{ hours: number }>()

const approvalOnly = defineEndpoint({
  authorization: read,
  async handler({ authorize, respond }) {
    return respond(201, { saved: true }, { approval: await authorize({ staffId: 1, hours: 2 }) })
  },
})
expectTypeOf<Awaited<ReturnType<typeof approvalOnly>>>().toEqualTypeOf<{ saved: boolean }>()

// @ts-expect-error ordinary success is not an authorized response
defineEndpoint({ authorization: read, handler: () => ({ hours: 1 }) })
// @ts-expect-error status helpers outside the bound responder cannot produce success
defineEndpoint({ authorization: read, handler: () => createResponse(200, {}) })
// @ts-expect-error native responses cannot replace approved responses
defineEndpoint({ authorization: read, handler: () => new Response('raw') })
// @ts-expect-error undefined is not an approved no-content response
defineEndpoint({ authorization: read, handler: () => undefined })
// @ts-expect-error redirects also require approval
defineEndpoint({ authorization: read, handler: () => createResponse(302, null) })

defineEndpoint({
  get: { authorization: 'public', handler: () => ({ ok: true }) },
  post: {
    validate,
    responses,
    authorization: policy,
    async handler({ validated, authorize, respond }) {
      return respond(200, validated.body, { approval: await authorize(validated.body) })
    },
  },
})
// @ts-expect-error each declared method enforces its own contract
defineEndpoint({ post: { authorization: read, handler: () => new Response('raw') } })

const conditionalAuthorization = Math.random() > 0.5 ? 'public' : read
// @ts-expect-error the presence of explicit authorization must be known when authoring the handler
defineEndpoint({ authorization: conditionalAuthorization, handler: () => true })

const misspelled = { id: 'read', aproove: () => true }
// @ts-expect-error an unknown property cannot silently skip the explicit policy
defineEndpoint({ authorization: misspelled, handler: () => true })

const pagination = { kind: 'cursor', item: z.object({ hours: z.number() }) } as const
defineEndpoint({
  pagination,
  authorization: read,
  async handler({ validated, authorize, respond }) {
    const hours = validated.query.limit
    const approval = await authorize({ staffId: 1, hours })
    return respond(200, { items: [{ hours }] }, { approval })
  },
})
const unapprovedPage = () => ({ items: [{ hours: 1 }] })
// @ts-expect-error a generated pagination envelope requires approval too
defineEndpoint({ pagination, authorization: read, handler: unapprovedPage })

const optionalRedirect = { body: z.null(), approval: 'optional' } as const
const redirectPolicy = read
const empty = () => {
  throw new Error()
}
defineEndpoint({
  authorization: redirectPolicy,
  // @ts-expect-error success statuses cannot waive approval
  responses: { 200: optionalRedirect },
  handler: empty,
})
// @ts-expect-error a waiver requires an explicit policy
defineEndpoint({ authorization: 'public', responses: { 303: optionalRedirect }, handler: empty })
defineEndpoint({
  authorization: policy,
  responses: { '303': optionalRedirect, 302: z.null(), 200: z.null() },
  handler({ respond }) {
    // @ts-expect-error the other redirect still needs approval
    respond(302, null)
    // @ts-expect-error success needs approval
    respond(200, null)
    return respond(303, null, { headers: { location: '/login' } })
  },
})

const team = defineEndpointMiddleware({
  responses: { 409: z.object({ reason: z.string() }) },
  provide(_, _dependencies, fail) {
    if (Math.random() < 0) return fail(409, { reason: 'missing team' })
    // @ts-expect-error only declared failure bodies are accepted
    if (Math.random() < 0) return fail(409, { reason: 1 })
    // @ts-expect-error only declared failure statuses are accepted
    if (Math.random() < 0) return fail(404, { reason: 'missing team' })
    return { id: 1 }
  },
})
const teamName = defineEndpointMiddleware({
  requires: { team },
  provide: (_, { team }) => String(team.id),
})
const teamRoute = defineEndpoint({
  get: {
    provide: { teamName },
    handler({ endpointContext }) {
      expectTypeOf(endpointContext.teamName).toEqualTypeOf<string>()
      // @ts-expect-error only directly declared dependencies are exposed
      expectTypeOf(endpointContext.team).toBeUnknown()
      return 1
    },
  },
})
type TeamContract = import('../../src/runtime').EndpointDefinitionFromRoute<
  (typeof teamRoute)['~routeDef'],
  'get'
>
type TeamResult = import('../../src/runtime').EndpointResult<{
  path: '/team'
  method: 'get'
  definition: TeamContract
  handlerReturn: number
}>
expectTypeOf<Extract<TeamResult, { status: 409 }>['body']>().toEqualTypeOf<{ reason: string }>()
