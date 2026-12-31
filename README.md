# Nuxt Endpoints

[![npm version](https://img.shields.io/npm/v/nuxt-endpoints/latest.svg?style=flat&colorA=18181B&colorB=28CF8D)](https://npmjs.com/package/nuxt-endpoints)
[![npm downloads](https://img.shields.io/npm/dm/nuxt-endpoints.svg?style=flat&colorA=18181B&colorB=28CF8D)](https://npm.chart.dev/nuxt-endpoints)
[![License](https://img.shields.io/npm/l/nuxt-endpoints.svg?style=flat&colorA=18181B&colorB=28CF8D)](https://github.com/nuxt-endpoints/nuxt-endpoints/blob/main/LICENSE)
[![Nuxt](https://img.shields.io/badge/Nuxt-18181B?logo=nuxt.js)](https://nuxt.com)

Validate Nuxt server requests, type responses by HTTP status, and generate OpenAPI 3.1 from one endpoint definition. Start with an inferred handler return and add response schemas when you need them.

[Documentation](https://nuxt-endpoints.github.io/nuxt-endpoints/) · [Type playground](https://nuxt-endpoints.github.io/nuxt-endpoints/playground)

[Authorization policies](https://nuxt-endpoints.github.io/nuxt-endpoints/docs/authorization) declare a `guard` before the handler and an `approve` decision for resource-specific operations. Policies and handlers can share typed, request-scoped middleware values.

On Nuxt 4.7, keep the default Nitro 2 setup or [switch to Nitro 3](https://nuxt-endpoints.github.io/nuxt-endpoints/docs/getting-started#nitro-3). Nuxt Endpoints works with `nitroLegacy: false` on Nitro 3.

## Quick start

Install the module and a schema library (this example uses Zod).

```bash
npx nuxt module add nuxt-endpoints
npm install zod
```

On Nuxt 4.6 and 4.7, enable native fetch typing for `useFetch` and `$fetch`.

```ts
export default defineNuxtConfig({
  modules: ['nuxt-endpoints'],
  experimental: { routeTypedFetch: true },
  endpoints: { client: { nativeFetch: true } },
})
```

```ts
// server/api/users/[id].get.ts
import { z } from 'zod'
export default defineEndpoint({
  summary: 'Get a user',
  validate: {
    params: z.object({ id: z.coerce.number() }),
  },
  responses: {
    200: z.object({ id: z.number(), name: z.string() }),
    404: z.object({ message: z.string() }),
  },
  handler: (event) => {
    const id = event.validated.params.id
    if (id === 1) return { id, name: 'Tom' }
    return event.respond(404, { message: 'User not found' })
  },
})
```

Call the route with Nuxt’s `useFetch`. The HTTP status narrows the error body.

```vue
<script setup lang="ts">
const { data, error } = await useFetch('/api/users/2')

if (error.value?.status === 404) console.log(error.value.data?.message)
else if (data.value) console.log(data.value.name)
</script>
```

Nuxt Endpoints supports Nuxt 4.4.2 and later Nuxt 4 releases. On Nuxt 4.4 and 4.5, use the generated `$endpoint` and `useEndpoint` clients. See [Compatibility](https://nuxt-endpoints.github.io/nuxt-endpoints/docs/getting-started#compatibility) for Nitro version support.

## Integration guides

- [Call endpoints inside Nitro and expose selected MCP tools](./site/content/docs/server-tools.md)
- [Stream typed events with Fetch and Vue](./site/content/docs/event-streams.md)
- [Export a client contract and check mock or live responses](./site/content/docs/external-contracts.md)

## Contributing

See [CONTRIBUTING.md](./CONTRIBUTING.md) for local setup, checks, and guidelines.

## License

[MIT](./LICENSE). See [Third-Party Notices](./THIRD_PARTY_NOTICES.md) for
attributions that apply to bundled documentation assets.
