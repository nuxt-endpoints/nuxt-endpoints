import { expectTypeOf } from 'vitest'
import { z } from 'zod'
import {
  createResponse,
  createTestApproval,
  defineAutomaticPolicy,
  defineEndpoint,
  defineExplicitPolicy,
} from '../../src/runtime'
import type { Approval } from '../../src/runtime'

const automatic = defineAutomaticPolicy({
  id: 'allocation:write',
  evaluate({ request }) {
    return { allow: true, value: { staffId: request.url.length } }
  },
})
const explicit = defineExplicitPolicy({
  id: 'allocation:update',
  contextFrom: automatic,
  evaluate({ authorizationContext }, input: { hours: number }) {
    expectTypeOf(authorizationContext).toEqualTypeOf<{ staffId: number }>()
    return { allow: true, value: { staffId: authorizationContext.staffId, hours: input.hours } }
  },
})
const stringStaff = defineAutomaticPolicy({
  id: 'staff:string',
  evaluate: () => ({ allow: true, value: { staffId: 'staff-1' } }),
})
defineEndpoint({
  // @ts-expect-error the explicit evaluator expects a numeric staffId
  authorization: { automatic: stringStaff, explicit },
  handler: () => {
    throw Error()
  },
})

const read = defineExplicitPolicy({
  id: 'allocation:read',
  evaluate(_, input: { staffId: number; hours: number }) {
    return { allow: true, value: input }
  },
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

const automaticOnly = defineEndpoint({
  authorization: { automatic },
  validate,
  responses,
  handler({ authorizationContext, validated }) {
    expectTypeOf(authorizationContext).toEqualTypeOf<{ staffId: number }>()
    return validated.body
  },
})
expectTypeOf<Awaited<ReturnType<typeof automaticOnly>>>().toEqualTypeOf<{ hours: number }>()

const both = defineEndpoint({
  validate,
  responses,
  authorization: { automatic, explicit },
  async handler({ authorizationContext, validated, authorize, respond }) {
    expectTypeOf(authorizationContext).toEqualTypeOf<{ staffId: number }>()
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

const explicitOnly = defineEndpoint({
  authorization: { explicit: read },
  async handler({ authorize, respond }) {
    return respond(201, { saved: true }, { approval: await authorize({ staffId: 1, hours: 2 }) })
  },
})
expectTypeOf<Awaited<ReturnType<typeof explicitOnly>>>().toEqualTypeOf<{ saved: boolean }>()

// @ts-expect-error the explicit policy requires context supplied by automatic
defineEndpoint({ authorization: { explicit }, handler: () => createResponse(404, {}) })
// @ts-expect-error ordinary success is not an authorized response
defineEndpoint({ authorization: { explicit: read }, handler: () => ({ hours: 1 }) })
// @ts-expect-error status helpers outside the bound responder cannot produce success
defineEndpoint({ authorization: { explicit: read }, handler: () => createResponse(200, {}) })
// @ts-expect-error native responses cannot replace approved responses
defineEndpoint({ authorization: { explicit: read }, handler: () => new Response('raw') })
// @ts-expect-error undefined is not an approved no-content response
defineEndpoint({ authorization: { explicit: read }, handler: () => undefined })
// @ts-expect-error redirects also require approval
defineEndpoint({ authorization: { explicit: read }, handler: () => createResponse(302, null) })

defineEndpoint({
  get: { authorization: 'public', handler: () => ({ ok: true }) },
  post: {
    validate,
    responses,
    authorization: { automatic, explicit },
    async handler({ validated, authorize, respond }) {
      return respond(200, validated.body, { approval: await authorize(validated.body) })
    },
  },
})
// @ts-expect-error each declared method enforces its own contract
defineEndpoint({ post: { authorization: { explicit: read }, handler: () => new Response('raw') } })

const conditionalAuthorization = Math.random() > 0.5 ? 'public' : { explicit: read }
// @ts-expect-error the presence of explicit authorization must be known when authoring the handler
defineEndpoint({ authorization: conditionalAuthorization, handler: () => true })

const misspelled = { automatic, explict: read }
// @ts-expect-error an unknown property cannot silently skip the explicit policy
defineEndpoint({ authorization: misspelled, handler: () => true })

const pagination = { kind: 'cursor', item: z.object({ hours: z.number() }) } as const
defineEndpoint({
  pagination,
  authorization: { explicit: read },
  async handler({ validated, authorize, respond }) {
    const hours = validated.query.limit
    const approval = await authorize({ staffId: 1, hours })
    return respond(200, { items: [{ hours }] }, { approval })
  },
})
const unapprovedPage = () => ({ items: [{ hours: 1 }] })
// @ts-expect-error a generated pagination envelope requires approval too
defineEndpoint({ pagination, authorization: { explicit: read }, handler: unapprovedPage })

const optionalRedirect = { body: z.null(), approval: 'optional' } as const
const policy = { explicit: read }
const empty = () => {
  throw new Error()
}
// @ts-expect-error success statuses cannot waive approval
defineEndpoint({ authorization: policy, responses: { 200: optionalRedirect }, handler: empty })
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
