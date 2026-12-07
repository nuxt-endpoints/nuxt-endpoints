---
title: Authorization
description: Declare endpoint authorization policies and require a request-bound approval for resource access.
---

Set `authorization` to a policy or to `'public'`. A policy can declare a guard, an approval decision, or both.

| Policy    | When it runs                                                | Handler contract                                       |
| --------- | ----------------------------------------------------------- | ------------------------------------------------------ |
| `guard`   | After request validation and before any idempotency lookup  | Returning false sends 403 and skips the handler.       |
| `approve` | When the handler calls `authorize`                          | A successful decision issues a request-bound approval. |
| Both      | The guard must pass before the handler can call `authorize` | An approved response still requires an approval.       |

Set `endpoints.authorization.requireDeclaration: true` to require a declaration for every Nuxt Endpoints route and every declared method in a method group. Both TypeScript and Nuxt's route discovery enforce the setting. Write `authorization: 'public'` for a public endpoint.

```ts
// nuxt.config.ts
export default defineNuxtConfig({
  endpoints: { authorization: { requireDeclaration: true } },
})
```

Run `vp exec nuxi prepare` in CI to report missing declarations together with the HTTP method, route, and handler file.

## Share request context

Export a provider as the default middleware in `server/middleware/`. Nitro registers it per request. Nuxt Endpoints obtains its value lazily and shares the result between the policy, other providers, and the handler on that request.

```ts
// server/middleware/membership.ts
export default defineEndpointMiddleware({
  async provide(event) {
    const session = await getSession(event)
    return session ? findMembership(session.userId, getRequestTenantId(event)) : null
  },
})
```

Use `requires: { membership }` in a policy or provider to declare a dependency. A provider receives its dependencies as the second argument to `provide(event, dependencies)`. A route can declare `provide: { membership }` to read the value at `event.endpointContext.membership`. Route-only dependencies resolve just before the handler executes. Cyclic dependencies fail during endpoint construction. A provider must be registered as middleware on every route that requests it.

A provider may declare failure responses and call its third argument, `fail`, to stop processing. For example, with `responses: { 404: missingTenantSchema }`, return `fail(404, { message: 'Unknown tenant' })`. Nuxt Endpoints validates the failure body and includes transitive provider failures in the client and OpenAPI contract. An invalid response or an unexpected provider exception is a server error.

## Authorize an update

```ts
// server/api/allocations/[id].patch.ts
import membership from '../../middleware/membership'

const updateAllocation = definePolicy<{ allocation: Allocation; changes: AllocationChanges }>()({
  id: 'allocation:update',
  requires: { membership },
  guard: ({ context }) => context.membership?.canEditAllocations === true,
  approve({ context, input: { allocation, changes } }) {
    if (
      !context.membership ||
      context.membership.tenantId !== allocation.tenantId ||
      allocation.closed
    ) {
      return deny()
    }
    return allow({ allocationId: allocation.id, hours: changes.hours })
  },
})

export default defineEndpoint({
  authorization: updateAllocation,
  validate: { params: allocationParamsSchema, body: allocationChangesSchema },
  responses: { 200: savedAllocationSchema, 404: errorSchema },
  handler({ validated, authorize, respond }) {
    return db.transaction(async (tx) => {
      const allocation = await loadAllocationForUpdate(tx, validated.params.id)
      if (!allocation) return respond(404, { message: 'Allocation not found' })
      const approval = await authorize({ allocation, changes: validated.body })
      return respond(200, await saveAllocation(tx, approval), { approval })
    })
  },
})
```

`definePolicy`, `defineEndpointMiddleware`, `allow`, and `deny` are server auto-imports and runtime exports. Use `definePolicy({ id, guard })` for an entry check. For an approval based solely on context, omit the input type and call `authorize()`. A denied approval returns 403. Declared 4xx and 5xx responses can be returned before approval. When a policy declares `approve`, return successful responses through `respond(status, body, { approval })`.

## Redirects

Set `approval: 'optional'` on a redirect response to allow the handler to return that status before resource authorization. Choose the location in the handler.

```ts
authorization: updateAllocation,
responses: {
  200: savedAllocationSchema,
  303: { body: z.null(), approval: 'optional' },
},
async handler({ context, authorize, respond }) {
  if (!context.session) return respond(303, null, { headers: { location: loginUrl } })
  // Continue with resource authorization and saving.
}
```

The option applies to every response with that status on the endpoint, including a redirect after a write. A save function can independently require approval. The eligible statuses are 301, 302, 303, 307 and 308. Other redirects and successful responses still require approval. The policy guard runs before the handler.

## Transaction and application boundaries

The endpoint contract checks for approval before returning a successful response. The application controls the transaction, how it binds the approved resource to the write, and how it validates and consumes human confirmation records. A write executed before authorization has already happened when the response is checked. Direct writes to the HTTP response through H3 or Node.js bypass the endpoint responder.

A membership resolved for the entry guard describes the caller at that time. If revocation must take effect before commit, recheck membership with appropriate database concurrency controls inside the transaction and pass that result to `authorize`.

Pass a lazy loader such as `loadCurrent: () => loadAllocationForUpdate(tx, draft)` to the policy if it only needs the locked row in certain branches. When a service owns the operation, it can return the saved value and approval together, or accept an approval from its caller.

An approval decision covers one resource or a defined set. For a move between two projects, use a single policy that receives both projects. Use query filters or row-level security for collections and domain-level decisions for batch operations with partial success.

A transport adapter exposing the same endpoint should dispatch through the endpoint runtime and supply the authenticated caller and connection scopes to its request context. HTTP security metadata belongs in the policy's `openApi.http` field.

## Idempotency

The policy guard runs before any idempotency lookup, including a completed replay. Protected routes require a [scope resolver](/docs/idempotency) keyed by trusted identity. Include both tenant and user when permissions are user-specific. Use the same principal namespace for original requests and their retries. Protected routes include their policy IDs in the request fingerprint. With the same principal scope, a retry of a request recorded before authorization was enabled returns 422 until the record expires. This prevents the retry from replaying the old response or repeating the write.

On a route with an approval decision, a completed record returns 403 by default. Set a route override in `server/endpoints/runtime.ts` when retries should return the cached result. Use `replayAuthorization: 'allow'` when the current caller's scope and entry authorization suffice, or use a callback to check current access to the resource. The callback receives the current request context and the stored response, and must return `true` to release it. A completed replay skips the mutation handler.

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

const approval = createTestApproval(updateAllocation, {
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

Schemes can also be registered in the application OpenAPI document. Schemes within the same requirement object are jointly required. Separate objects are alternatives. A public endpoint emits `security: []` to override document-level security. [OpenAPI Security Requirement Object](https://spec.openapis.org/oas/v3.1.1.html#security-requirement-object)

Nuxt Endpoints adds public policy descriptions to the operation and its 403 response while retaining application-defined 403 schemas and descriptions. Enable `endpoints.openApi.authorizationExtension: true` to also emit public policy IDs or `'public'` under `x-ne-authorization`. Approval values, evaluators, connection-only scopes, and per-request decisions stay out of the HTTP document.
