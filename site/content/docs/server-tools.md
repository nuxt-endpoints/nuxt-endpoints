---
title: Server calls and MCP tools
description: Reuse selected endpoint contracts inside Nitro and expose them to an MCP host.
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

## MCP tools

The adapter works with an explicit list of tools. This example uses the low-level server in version 1 of `@modelcontextprotocol/sdk`. Install the SDK in the host app. The module has no dependency on it.

```ts
// server/utils/create-tools-server.ts
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { createEndpointTools } from '#nuxt-endpoints/mcp'

export function createToolsServer(trustedHeaders: Headers) {
  const tools = createEndpointTools([
    {
      name: 'get_user',
      path: '/api/users/:id',
      method: 'get',
      description: 'Look up a user by ID',
    },
  ])
  const server = new Server(
    { name: 'directory', version: '1.0.0' },
    { capabilities: { tools: {} } },
  )
  server.setRequestHandler(ListToolsRequestSchema, () => tools.listTools())
  server.setRequestHandler(CallToolRequestSchema, ({ params }, extra) =>
    tools.callTool(params, { headers: trustedHeaders, signal: extra.signal }),
  )
  return server
}
```

Create a server per authenticated caller and connect it to your host’s transport. Use credentials scoped to the destination API. The host handles authentication, tool visibility and confirmation for writes. A confirmation cannot grant resource access. The endpoint still enforces its policy.

The model supplies only declared `params`, `query` and `body` fields. For this tool the arguments are `{ "params": { "id": "123" } }`. The adapter derives the input schema from validators and returns successful JSON as `structuredContent` with `status` and `body`. Review the entire successful body before exposing a route. Failure results omit response bodies, headers and exception details. Media contracts and schemas requiring external references are unsupported.

When an argument would select a different route, the tool stays listed because other values may be valid. The call returns `isError: true` and `structuredContent.code: "ENDPOINT_ROUTE_CONFLICT"`. Check the arguments before retrying. The tool result omits internal route names and parameter values.

Tool discovery accepts flat query objects with scalar fields and repeated scalar values. Nested objects and arrays of arrays fail discovery. Use standalone schemas without references. Private defaults and examples are removed from nested schemas too.

On HTTP 409, `IDEMPOTENCY_REQUEST_IN_FLIGHT` means the original operation is still running. For `IDEMPOTENCY_LEASE_LOST`, the operation may have completed without recording its result. Reconcile its effects before retrying. Only these known problem codes are forwarded.
