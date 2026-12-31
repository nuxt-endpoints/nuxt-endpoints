---
title: External clients and testing
description: Generate an allowlisted API package for Node.js, other Nuxt apps, mocks and HTTP assertions.
---

## Export a package

Choose the exact endpoint templates and methods you want to distribute. For example, suppose the GET endpoint below accepts a string ID and returns a user or a 404 message.

```ts
// nuxt.config.ts
export default defineNuxtConfig({
  modules: ['nuxt-endpoints'],
  endpoints: {
    contractExport: {
      enabled: true,
      packageName: '@acme/users-api',
      version: '1.0.0',
      outputDir: './generated/users-api',
      include: [{ path: '/api/users/:id', method: 'get' }],
    },
  },
})
```

The client trusts the service to return JSON matching the declared schema. It checks HTTP status and media type and parses JSON, but does not validate the decoded body. Validate untrusted responses separately. Set the idempotency key through `idempotencyKey`. The per-request credentials callback cannot override this header.

Run Nuxt prepare or build. Use an empty directory dedicated to the generated package. Install that directory as a local dependency or distribute it through your package registry. Review the generated schemas before distribution. The package contains a manifest, JavaScript metadata and structural TypeScript declarations. No handler, credential provider or policy runs in the consumer.

Format 1 supports explicit JSON responses, empty HTTP statuses, flat path and query parameters, headers, idempotency and declared shared failures. Dates described as date-time strings travel as strings. Use explicit schemas instead of inferred handler output. Media, pagination, forms, references and unsupported schema keywords fail export. A generated fingerprint identifies the selected contract. It does not check compatibility with a deployed service.

## Call a remote endpoint

```ts
import { contract } from '@acme/users-api'
import { createExternalEndpointClient } from 'nuxt-endpoints/client'

const users = createExternalEndpointClient({
  contract,
  baseURL: 'https://users.example.com',
  headers: async () => ({ authorization: 'Bearer ' + (await getAccessToken()) }),
})

const request = users('/api/users/:id', { method: 'get', params: { id: '123' } })
const result = await request
if (result.status === 200) console.log(result.body.name)
const raw = await request.raw()
```

Choose a trusted base URL when creating the client. Credentials are resolved per dispatch. Keep private tokens on the server and scope clients to the current caller during SSR. Redirects are rejected. Await and raw share a single dispatch and idempotency key. Reuse an explicit key across separate retries. The client checks the status and media type. Use the testing helpers when you also need runtime schema checks.

## Check a real response

Install the optional validators in the project running the tests. The ordinary client and generated package do not need them.

```sh
vp add -D ajv@8 ajv-formats@3
```

Each response must match one complete variant, including its required headers. Optional headers are checked when present. For example, a framework denial and an application error can share HTTP 403 without sharing their headers.

```ts
import { createEndpointTesting } from 'nuxt-endpoints/testing'

const { assertEndpointResponse, mockEndpoint, testEndpoint } = createEndpointTesting(contract)
await assertEndpointResponse('/api/users/:id', {
  method: 'get',
  response: raw,
  expectedStatus: 200,
})
const denied = await testEndpoint('/api/users/:id', {
  method: 'get',
  expectedStatus: 403,
  request: () => fetch('https://users.example.com/api/users/123'),
})
```

This example assumes the route declares an authorization policy. Assertions read a clone and check status, content type, declared headers, body presence and JSON Schema. A live request exercises the server’s validation and authorization. Assert side effects separately. Custom refinements that JSON Schema cannot express still require server tests.

## Share mocks across test runners

```ts
const mocks = [
  mockEndpoint('/api/users/:id', {
    method: 'get',
    params: { id: '123' },
    response: { status: 200, body: { id: '123', name: 'Test User' } },
  }),
  mockEndpoint('/api/users/:id', {
    method: 'get',
    resolve: ({ params }) => ({
      status: 404,
      body: { message: 'Unknown user ' + params.id },
    }),
  }),
]
```

Static path segments win first, then the number of matching conditions. Ties throw. Omitted conditions are unrestricted. A resolver receives decoded path strings, URLSearchParams, Headers and an unvalidated JSON body. Mock responses are checked against the exported contract. A mock cannot establish whether a caller has permission.

```ts
import { http, passthrough } from 'msw'
import { setupServer } from 'msw/node'
import { toMswHandlers } from 'nuxt-endpoints/testing/msw'

const origin = 'https://users.example.com'
const server = setupServer(...toMswHandlers(mocks, { http, passthrough }, origin, 'error'))
server.listen()
// Close the server in test teardown.
```

```ts
import { installEndpointMocks } from 'nuxt-endpoints/testing/playwright'

await installEndpointMocks(page, mocks, origin, 'error')
```

Install MSW or Playwright only in the test project that uses it. The adapters default to bypassing unmatched requests. Pass `'error'` for strict matching on the supplied origin. Page routing covers browser requests. Block service workers in the browser context if they intercept those requests. For SSR, intercept inside the Node process or run a test server.

Mock body matching supports JSON requests. Requests with non-JSON bodies follow the unmatched policy. When a strict match or a resolver fails, the Playwright adapter logs the cause in the test process and aborts the browser request. A bypassed request continues to the next handler.
