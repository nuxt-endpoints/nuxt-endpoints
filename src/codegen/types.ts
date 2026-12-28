import type { NitroRouteHandlerDescriptor } from '../nitro-route-handlers'
import type { FormFieldAttributes } from '../runtime/form-schema'
import type { EndpointIdempotencyMetadata } from '../runtime/contract'
import type { EndpointPaginationRouteMetadata } from '../runtime/pagination'

// Mirrors `resolver.resolve` (from `@nuxt/kit`'s `createResolver`), which every
// codegen builder receives so generated import specifiers stay relative to
// the module's own location rather than to whichever file calls the builder.
export type ResolvePath = (path: string) => string

// The composed handler shape build-time endpoint detection produces: a Nitro
// route handler augmented with normalized contract metadata. Every codegen
// builder consumes this same shape, so it is the one export both module.ts and
// the generators below share instead of redeclaring it.
export type EndpointRouteHandler = Omit<NitroRouteHandlerDescriptor, 'route' | 'method'> & {
  route: string
  method: string
  name?: string
  idempotency?: EndpointIdempotencyMetadata
  // Set when the route declares a media response, so the generated client
  // config can tell the fetcher not to parse this route's body.
  mediaResponse?: true
  sse?: { names: readonly string[]; maxEventBytes: number }
  // Set when the route declares `form`. The field attributes are derived here,
  // at build time, so the client receives plain HTML attributes and no schema
  // object ever reaches the browser.
  form?: EndpointFormRouteMetadata
  pagination?: EndpointPaginationRouteMetadata
  // Set when this entry was expanded from one method-suffix-free route file.
  // Nitro initially contributes a `default` return for that dispatcher;
  // module.ts removes it and contributes one schema entry per method.
  methodGroup?: true
}

// The slice of `ResolvedEndpointsModuleOptions` (module.ts) the type/client
// generators need: just the client feature toggles, not query or OpenAPI
// settings. Kept narrow so codegen has no reason to import module.ts's option
// type back, which would create a cycle; `resolvedOptions` in module.ts is a
// structural superset and is passed in as-is.
export type EndpointFormRouteMetadata = {
  /** The page URL a native form submits to. */
  action: string
  /** GET projects query fields; POST projects a form-encoded body. */
  method: 'get' | 'post'
  /** Success target template over the response body, e.g. `/todos/{id}`. */
  redirect?: string
  /** The encoding the declared form member accepts. */
  enctype: string
  /** One attribute set per declared field, derived from the form member. */
  fields: Record<string, FormFieldAttributes>
}

export type EndpointClientCodegenOptions = {
  client: {
    raw: boolean
  }
  serverRouteConfigPath?: string
  nativeFetch?: boolean
  otherRoutes?: { path: string; method?: string }[]
  nativeServerRoutes?: readonly NativeServerRoute[]
}

/** Route segments supplied by Nuxt's server builder via `server:routes`. */
export type NativeServerRoute = {
  route?: string
  method?: string
  handler?: string
  middleware?: boolean
  segments?: readonly ({ type: 'static'; value: string } | { type: 'dynamic' | 'wildcard' })[]
}
