---
title: Server calls
description: Reuse selected endpoint contracts inside Nitro.
---

## Server calls

Use the server-only imports inside a Nitro handler after startup. The path is a route template. The method selects the validator and response types for that method.

```ts
import { getEndpointContract, invokeEndpoint } from '#nuxt-endpoints/server'

export default async function () {
  const contract = getEndpointContract('/api/users/:id', 'GET')
  const result = await invokeEndpoint('/api/users/:id', 'GET', {
    params: { id: '123' },
  })
  return { summary: contract.definition.summary, status: result.status, body: result.body }
}
```

`contract.validate` exposes the original params, query, headers and body validators. Inspect `contract.definition` for response validators and authorization, and `contract.serverResponseMaps` for shared responses. Keep these objects on the server.

Use the route template without the application prefix. For example, with `app.baseURL: '/shop/'`, call `/api/users/:id`. Nitro receives the request under `/shop/api/users/` with the supplied ID.

For a top-level query field declared as an array, one occurrence becomes a one-element array. An empty array and an omitted key have the same URL. A missing required array becomes `[]` before validation. Use a minimum length of one to require a value. A missing optional array stays absent so schema defaults still apply.

A signal that is already aborted prevents dispatch. Cancelling after a handler has started does not roll back its side effects.

Invocation sends a fresh request through the local Nitro app. The destination runs middleware, providers, validation, guards and resource approval. Pass raw inputs so transforms run once. Supply trusted headers explicitly for each call. No incoming cookies, identity or grants are copied automatically. To replay a mutation, pass the same `idempotencyKey` each time.

This API supports JSON endpoints, scalar path parameters and flat query values including repeated fields. A parameter that would select a more specific route is rejected. Use an ordinary server adapter route for these imports. Endpoint modules themselves are evaluated outside Nitro during discovery.

### Route conflicts

If both `/api/users/:id` and `/api/users/me` exist, calling the first with `id: 'me'` rejects with `error.code === 'ENDPOINT_ROUTE_CONFLICT'`. Call the fixed endpoint explicitly if you intend to use it. The server error identifies the requested template and, when available, the competing route. Catch this error in your adapter to avoid an unhandled HTTP 500. Ordinary HTTP requests keep Nitro's usual routing.

Nitro 3 checks the route selected by H3 in middleware. Nitro 2 checks the discovered routes with H3's router before dispatch and rejects ambiguous method fallbacks. Keep internal calls outside proxy and redirect prefixes. Those rules can run before middleware.

A body map containing only a schema for `application/json` is supported. Mixed encodings and raw byte members are rejected before dispatch. Path parameters cannot contain `?` or `#`. A successful JSON string is encoded as a JSON string, including its quotes.

An idempotent operation can return 403 if the server denies access to a stored result. The original operation may already have committed. Do not repeat it with a new key solely because replay was denied.
