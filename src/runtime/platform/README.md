# The platform seam

Everything this runtime needs from [h3](https://github.com/h3js/h3) and
[Nitro](https://github.com/nitrojs/nitro) lives in this directory. Nothing
outside it imports either package; `test/platform-isolation.test.ts` pins that
boundary.

Until 0.7.x this was two files, `src/runtime/h3-adapter.ts` and
`src/runtime/wire.ts`; they are split by role so that each file answers one
question about the platform.

```mermaid
flowchart TB
    contract["contract layer<br/>defineEndpoint · client types · OpenAPI · idempotency"]
    subgraph seam["src/runtime/platform"]
        direction LR
        request["request.ts<br/>read the request"]
        response["response.ts<br/>write the response"]
        handler["handler.ts<br/>event & registration"]
        middleware["middleware.ts<br/>middleware & redirects"]
        dispatch["server-fetch.ts<br/>internal dispatch"]
        wire["wire.ts<br/>JSON projection"]
    end
    h3["h3 — execution"]
    nitro["Nitro — build, serving, fetch types"]

    contract --> seam
    request --> h3
    response --> h3
    handler --> h3
    middleware --> h3
    dispatch --> nitro
    wire --> nitro
```

| File              | Role                                                                    |
| ----------------- | ----------------------------------------------------------------------- |
| `request.ts`      | Query, headers, and the four body shapes a contract can declare         |
| `response.ts`     | The status and headers a declared contract resolves to; internal errors |
| `handler.ts`      | The `RuntimeEvent` alias, handler registration, method dispatch input   |
| `middleware.ts`   | Middleware registration, continuation, and redirects                    |
| `server-fetch.ts` | Internal requests for native form submissions                           |
| `wire.ts`         | What a handler return looks like after JSON serialization               |

## Selecting the server runtime

The local `package.json` maps the private H3 import to H3 1 for
route discovery and unit tests. In `nitro:config` the module binds this import
to the server selected by Nuxt. Nitro 3 uses `nitro/h3`.
The type-only H3 import follows the host’s generated TypeScript paths.

The form plugin supplies the active Nitro app to the bridge. Internal
requests use `app.fetch` on Nitro 3 and `app.localFetch` on Nitro 2. Both server plugins export plain functions accepted by either
version. The wire projection continues to use Nitro 2’s JSON types.
