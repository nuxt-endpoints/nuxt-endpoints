---
title: Authorization
description: Declare endpoint authorization policies and require a request-bound approval for resource access.
---

Declare `authorization` alongside `validate`, `responses`, and `handler`. Nuxt Endpoints validates the request, runs any automatic policy, then calls the handler. The handler controls when any explicit policy runs.

| Declaration               | Handler contract                                                                               |
| ------------------------- | ---------------------------------------------------------------------------------------------- |
| Omitted                   | Uses the standard endpoint contract.                                                           |
| `'public'`                | Explicitly allows public access.                                                               |
| `{ automatic }`           | Runs the policy before the handler and exposes its successful value as `authorizationContext`. |
| `{ explicit }`            | Exposes `authorize(input)` and requires approval for a successful response.                    |
| `{ automatic, explicit }` | The automatic policy's context is available to the handler and the explicit policy.            |

Set `endpoints.authorization.requireDeclaration: true` to require a declaration for every Nuxt Endpoints route and every declared method in a method group. Both TypeScript and Nuxt's route discovery enforce the setting. Write `authorization: 'public'` for a public endpoint.

```ts
// nuxt.config.ts
export default defineNuxtConfig({
  endpoints: { authorization: { requireDeclaration: true } },
})
```

Run `vp exec nuxi prepare` in CI to report missing declarations together with the HTTP method, route, and handler file.

## Define and call a policy

`defineAutomaticPolicy` and `defineExplicitPolicy` are server auto-imports. You can also import them from `nuxt-endpoints/runtime`. Assign each distinct policy a stable ID. Policies return `{ allow: true, value }` or `{ allow: false }`, synchronously or asynchronously. A denial produces HTTP 403.

Authentication middleware supplies trusted identity and connection information on the request event. In this example, the application supplies session lookup, allocation schemas, and database functions.

```ts
const requireAllocationWrite = defineAutomaticPolicy({
  id: 'allocation:write',
  evaluate({ event }) {
    const session = getAuthenticatedSession(event)
    if (!session?.permissions.includes('allocation:write')) return { allow: false }
    return { allow: true, value: { staffId: session.staffId } }
  },
})

const canUpdateAllocation = defineExplicitPolicy({
  id: 'allocation:update',
  contextFrom: requireAllocationWrite,
  openApi: { description: 'The allocation must belong to the caller and be open for editing.' },
  evaluate(
    { authorizationContext },
    { current, draft }: { current: Allocation; draft: AllocationDraft },
  ) {
    if (current.staffId !== authorizationContext.staffId || current.closed) {
      return { allow: false }
    }
    return {
      allow: true,
      value: { allocationId: current.id, hours: draft.hours },
    }
  },
})

export default defineEndpoint({
  validate: { body: allocationUpdateSchema },
  responses: { 200: savedAllocationSchema },
  authorization: {
    automatic: requireAllocationWrite,
    explicit: canUpdateAllocation,
  },
  async handler({ validated, authorize, respond }) {
    const draft = await prepareDraft(validated.body)
    return db.transaction(async (tx) => {
      const current = await loadAllocationForUpdate(tx, draft)
      const approval = await authorize({ current, draft })
      const saved = await saveAllocation(tx, approval)
      return respond(200, saved, { approval })
    })
  },
})
```

`contextFrom` infers the context for a separately defined explicit policy. Declare the automatic policy on the endpoint to run it. The endpoint checks that its automatic context satisfies the explicit evaluator.

`approval.payload` contains the value approved by the policy and has a shallow readonly type. A save function can require `Approval<'allocation:update', ApprovedAllocation>` and use the ID and values from that payload. TypeScript distinguishes approvals by policy ID. At runtime, the responder checks that the approval was issued for the current endpoint invocation and sends only the response body. The check does not rerun the policy.

Use `respond(status, body, { approval })` for an approved response, including status 200. Declared 4xx and 5xx responses can use `respond(status, body)`. On explicit endpoints the handler returns the responder's result, including for redirects and bodyless successes. Returning a raw `Response` triggers a type error. A runtime wrapper can return the downstream response from `next()` or provide a 4xx or 5xx response.

### Redirect before explicit authorization

Set `approval: 'optional'` on a redirect response to allow the handler to return that status before resource authorization. Choose the location in the handler.

```ts
authorization: { explicit: canUpdateAllocation },
responses: {
  200: savedAllocationSchema,
  303: { body: z.null(), approval: 'optional' },
},
async handler({ context, authorize, respond }) {
  if (!context.session) return respond(303, null, { headers: { location: loginUrl } })
  // Continue with resource authorization and saving.
}
```

The option applies to every response with that status on the endpoint, including a redirect after a write. A save function can independently require approval. The eligible statuses are 301, 302, 303, 307 and 308. Other redirects and successful responses still require approval. Automatic authorization runs before the handler.

## Transaction and application boundaries

The endpoint contract checks for approval before returning a successful response. The application controls the transaction, how it binds the approved resource to the write, and how it validates and consumes human confirmation records. A write executed before authorization has already happened when the response is checked. Direct writes to the HTTP response through H3 or Node.js bypass the endpoint responder.

Pass a lazy loader such as `loadCurrent: () => loadAllocationForUpdate(tx, draft)` to the policy if it only needs the locked row in certain branches. When a service owns the operation, it can return the saved value and approval together, or accept an approval from its caller.

An explicit policy covers one resource or a defined set. For a move between two projects, use a single policy that receives both projects. Use query filters or row-level security for collections and domain-level decisions for batch operations with partial success.

A transport adapter exposing the same endpoint should dispatch through the endpoint runtime and supply the authenticated caller and connection scopes to its request context. HTTP security metadata belongs in the policy's `openApi.http` field.

## Idempotency

Automatic authorization runs before any idempotency lookup, including a completed replay. Protected routes require a [scope resolver](/docs/idempotency) keyed by trusted identity. Include both tenant and user when permissions are user-specific. Use the same principal namespace for original requests and their retries. Protected routes include their policy IDs in the request fingerprint. With the same principal scope, a retry of a request recorded before authorization was enabled returns 422 until the record expires. This prevents the retry from replaying the old response or repeating the write.

On an explicit route, a completed record returns 403 by default. Set a route override in `server/endpoints/runtime.ts` when retries should return the cached result. Use `replayAuthorization: 'allow'` when the current caller's scope and entry authorization suffice, or use a callback to check current access to the resource. The callback receives the current request context and the stored response, and must return `true` to release it. A completed replay skips the mutation handler.

```ts
export default defineEndpointRuntime({
  // Keep the shared idempotency storage, scope and authorization settings.
  routes: {
    '/api/allocations/:id': {
      patch: {
        idempotency: {
          replayAuthorization: (context, response) =>
            canReadSavedAllocation(context.event, context.params, response.body),
        },
      },
    },
  },
})
```

## Test a save function

```ts
import { createTestApproval } from 'nuxt-endpoints/runtime'

const approval = createTestApproval(canUpdateAllocation, {
  allocationId: 'a1',
  hours: 4,
})
await saveAllocation(testTransaction, approval)
```

A detached test approval is accepted by typed domain code. The real endpoint responder always checks the invocation's issuance record, so a detached approval cannot authorize an HTTP response.

## OpenAPI

Use `openApi.description` on the policy for public denial conditions and `openApi.http` for HTTP security requirements.

```ts
openApi: {
  description: 'Changing an allocation requires write access.',
  http: {
    securitySchemes: { bearer: { type: 'http', scheme: 'bearer' } },
    security: [{ bearer: [] }],
  },
}
```

Schemes can also be registered in the application OpenAPI document. Schemes within the same requirement object are jointly required. Separate objects are alternatives. Requirements from automatic and explicit policies are combined so the operation satisfies both. A public endpoint emits `security: []` to override document-level security. [OpenAPI Security Requirement Object](https://spec.openapis.org/oas/v3.1.1.html#security-requirement-object)

Nuxt Endpoints adds public policy descriptions to the operation and its 403 response while retaining application-defined 403 schemas and descriptions. Enable `endpoints.openApi.authorizationExtension: true` to also emit public policy IDs or `'public'` under `x-ne-authorization`. Approval values, evaluators, connection-only scopes, and per-request decisions stay out of the HTTP document.
