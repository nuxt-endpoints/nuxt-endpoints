import * as h3 from '#nuxt-endpoints/h3'
import { runtimeServerFetch, type RuntimeApp } from './server-fetch'
import type { RuntimeMiddleware } from './middleware'

export type Route = { route: string; method?: string }
type Target = { path: string; method: string }

export class EndpointRouteConflict extends TypeError {
  readonly code = 'ENDPOINT_ROUTE_CONFLICT'

  constructor(target: Target, actual?: string) {
    super(
      '[nuxt-endpoints] Cannot safely invoke ' +
        target.method.toUpperCase() +
        ' ' +
        target.path +
        (actual
          ? '. Another route matched (' + actual + ').'
          : '. The destination could not be verified.') +
        ' Check the path parameters and route configuration.',
    )
  }
}

// Nitro 3 resolves the route before global middleware. Only a local Request
// can carry this symbol. No header or client-controlled value grants access.
const invocation = Symbol('nuxt-endpoints.invocation')
type Check = { target: Target; verified?: boolean; conflict?: EndpointRouteConflict }

export const verifyInvocation: RuntimeMiddleware = async (event, next) => {
  const context = event.context as {
    [invocation]?: Check
    matchedRoute?: Route
  }
  const check = context[invocation]
  if (!check) return next()
  const { target } = check
  const match = context.matchedRoute
  if (
    match?.route !== target.path ||
    event.method.toLowerCase() !== target.method ||
    (match.method && match.method.toLowerCase() !== target.method)
  ) {
    check.conflict = new EndpointRouteConflict(target, match?.route)
    return new Response(null, { status: 409 })
  }
  check.verified = true
  return next()
}

// The host can resolve 'h3' to v2 during type checking. Keep the v1-only
// probe local instead of treating it as a full event from the host.
type LegacyProbe = {
  path: string
  method: string
  context: { matchedRoute?: { path: string } }
}
type LegacyRouter = {
  use(path: string, handler: ReturnType<typeof h3.defineEventHandler>, method?: string): void
  handler(event: LegacyProbe): unknown
}

// H3 v1 selects the handler *after* middleware. Register inert handlers in
// Nitro order so H3 itself resolves precedence, wildcards and method fallback.
function legacyMatcher(routes: readonly Route[]) {
  const createRouter: unknown = Reflect.get(h3, 'createRouter')
  if (typeof createRouter !== 'function') throw new Error('[nuxt-endpoints] H3 router unavailable.')
  const router: LegacyRouter = createRouter()
  for (const { route, method } of routes) {
    router.use(
      route,
      h3.defineEventHandler(() => route),
      method,
    )
  }
  return async (target: Target, url: string) => {
    // H3 decodes the pathname before routing. Path parameters containing
    // literal percent signs or slashes were already rejected by targetPath.
    const path = decodeURIComponent(url)
    const event: LegacyProbe = { path, method: target.method.toUpperCase(), context: {} }
    const selected: unknown = await router.handler(event)
    // A method fallback can leave params from a different route in context.
    const matched = event.context.matchedRoute?.path
    if (selected !== target.path || matched !== target.path)
      throw new EndpointRouteConflict(target, matched)
  }
}

export function createInvocationFetch(
  app: RuntimeApp,
  routes: readonly Route[],
  forwardingRules: readonly string[] = [],
  baseURL = '/',
) {
  // Route templates and rules are relative to the application mount.
  const mount = baseURL.replace(/\/+$/, '')
  if (mount && (!/^\/(?!\/)/.test(mount) || /[?#\\]/.test(mount)))
    throw new TypeError('Internal endpoint calls require a local application base URL.')
  // Proxy and redirect rules run before middleware. Keep internal requests
  // out of those prefixes, including rules with dynamic suffixes.
  const blocked = forwardingRules.map((pattern) => {
    const index = pattern.search(/[:*?()]/)
    const prefix = index < 0 ? pattern.replace(/\/$/, '') : pattern.slice(0, index)
    return (path: string) =>
      index < 0
        ? path === prefix || path === prefix + '/'
        : path.startsWith(prefix) || path + '/' === prefix
  })
  const byTemplate = Map.groupBy(routes, ({ route }) => route)
  let verify: ReturnType<typeof legacyMatcher> | undefined
  return async (target: Target, url: string, init: RequestInit) => {
    // A template cannot identify the intended handler if another registration
    // serves the same method and path (including method-agnostic handlers).
    const registrations = byTemplate.get(target.path) ?? []
    if (
      registrations.filter(({ method }) => !method || method.toLowerCase() === target.method)
        .length > 1
    )
      throw new EndpointRouteConflict(target)
    const pathname = url.split('?', 1)[0]!
    if (blocked.some((matches) => matches(pathname) || matches(decodeURIComponent(pathname))))
      throw new EndpointRouteConflict(target)

    const destination = mount + url
    init.signal?.throwIfAborted()
    if ('fetch' in app) {
      const check: Check = { target }
      const request = new Request('http://nuxt-endpoints.local' + destination, init)
      Object.assign(request, { context: { [invocation]: check } })
      const response = await app.fetch(request)
      if (check.conflict) throw check.conflict
      // Authentication middleware can reject a request before this guard.
      if (!check.verified && response.ok) throw new EndpointRouteConflict(target)
      return response
    }
    verify ??= legacyMatcher(routes)
    await verify(target, pathname)
    // Matching can yield. Nitro 2 localFetch ignores an aborted signal.
    init.signal?.throwIfAborted()
    return runtimeServerFetch(app, destination, init)
  }
}
