import { hasHttpControlCharacter } from './idempotency'
import type { EndpointResult, EndpointRouteMapEntry } from './client'
import type {
  EndpointClientOptions,
  EndpointDefinition,
  EndpointResponsesContract,
  HttpMethod,
} from './contract'
import { isBodyMediaTypeMap } from './body-media-type'
import { replacePathParams } from './path-template'
import { runtimeServerFetch, type RuntimeApp } from './platform/server-fetch'
import { isJsonMediaType, isMediaResponseContract } from './response'

type Definition<R, P extends keyof R, M extends keyof R[P]> = EndpointRouteMapEntry<
  R,
  P,
  M
>['definition']
type Input<D extends EndpointDefinition> = (EndpointClientOptions<D> extends void
  ? {}
  : EndpointClientOptions<D>) & {
  /** Explicitly supplied by the server. No ambient request headers are forwarded. */
  headers?: HeadersInit
  signal?: AbortSignal
}
type Contract<D extends EndpointDefinition> = {
  validate: Pick<D, Extract<keyof D, 'params' | 'query' | 'headers' | 'body'>>
  definition: D
  serverResponseMaps: readonly EndpointResponsesContract[]
}

export type EndpointServer<R> = {
  getEndpointContract<
    P extends keyof R & string,
    M extends (keyof R[P] & HttpMethod) | Uppercase<keyof R[P] & HttpMethod>,
  >(
    path: P,
    method: M,
  ): Contract<Definition<R, P, Lowercase<M> & keyof R[P]>>
  invokeEndpoint<
    P extends keyof R & string,
    M extends (keyof R[P] & HttpMethod) | Uppercase<keyof R[P] & HttpMethod>,
  >(
    path: P,
    method: M,
    input: Input<Definition<R, P, Lowercase<M> & keyof R[P]>>,
  ): Promise<EndpointResult<EndpointRouteMapEntry<R, P, Lowercase<M> & keyof R[P]>>>
}

type Entry = {
  path: string
  method: string
  definition: EndpointDefinition
  serverResponseMaps: readonly EndpointResponsesContract[]
}
type Route = { route: string; method?: string }
type Invocation = {
  params?: unknown
  query?: unknown
  headers?: HeadersInit
  body?: unknown
  signal?: AbortSignal
  idempotencyKey?: string | true
}
let state: { app: RuntimeApp; entries: Map<string, Entry>; routes: readonly Route[] } | undefined

export function installEndpointServer(app: RuntimeApp, entries: Entry[], routes: readonly Route[]) {
  state = {
    app,
    entries: new Map(
      entries.map((entry) => [entry.method.toLowerCase() + ' ' + entry.path, entry]),
    ),
    routes,
  }
}

function lookup(path: string, method: string) {
  if (!state) throw new Error('Endpoint server has not initialized.')
  const entry = state.entries.get(method.toLowerCase() + ' ' + path)
  if (!entry) throw new Error('Unknown endpoint: ' + method + ' ' + path)
  return { entry, app: state.app, routes: state.routes }
}

export function getEndpointContract(path: string, method: string): Contract<EndpointDefinition> {
  const {
    entry: { definition, serverResponseMaps },
  } = lookup(path, method)
  const { params, query, headers, body } = definition
  return { definition, serverResponseMaps, validate: { params, query, headers, body } }
}

export function assertJsonEndpoint(contract: Contract<EndpointDefinition>) {
  const { definition, serverResponseMaps } = contract
  if (
    (definition.body && isBodyMediaTypeMap(definition.body)) ||
    [definition.responses, definition.middlewareResponses, ...serverResponseMaps].some((map) =>
      Object.values(map ?? {}).some(isMediaResponseContract),
    )
  ) {
    throw new TypeError('Only JSON endpoints can be invoked.')
  }
}

function scalar(value: unknown) {
  if (
    typeof value === 'string' ||
    typeof value === 'boolean' ||
    (typeof value === 'number' && Number.isFinite(value))
  )
    return String(value)
  throw new TypeError('Expected a scalar path or query value.')
}

function targetPath(path: string, method: string, input: Invocation, routes: readonly Route[]) {
  const params = input.params
  const target = replacePathParams(path, (key) => {
    if (!params || typeof params !== 'object' || !Object.hasOwn(params, key))
      throw new TypeError('Missing path parameter: ' + key)
    const value = scalar((params as Record<string, unknown>)[key])
    if (!value || /^\.{1,2}$|[/\\%]/.test(value) || hasHttpControlCharacter(value))
      throw new TypeError('Unsafe path parameter: ' + key)
    return encodeURIComponent(value)
  })
  if (!/^\/(?!\/)/.test(target) || new URL(target, 'http://localhost').pathname !== target)
    throw new TypeError('Invalid endpoint path.')
  // A parameter must never select a more specific route (including a plain Nitro handler).
  if (target !== path) {
    const parts = target.split('/').map(decodeURIComponent)
    const template = path.split('/')
    for (const route of routes) {
      if (route.route === path || (route.method && route.method.toLowerCase() !== method)) continue
      const other = route.route.split('/')
      if (
        other.length === parts.length &&
        other.every((part, i) => part.startsWith(':') || part === parts[i]) &&
        other.some((part, i) => template[i]?.startsWith(':') && !part.startsWith(':'))
      )
        throw new TypeError('Ambiguous endpoint path.')
    }
  }
  const query = new URLSearchParams()
  if (input.query !== undefined) {
    if (!input.query || typeof input.query !== 'object' || Array.isArray(input.query))
      throw new TypeError('Expected a query object.')
    for (const [key, value] of Object.entries(input.query)) {
      if (value !== undefined)
        for (const v of Array.isArray(value) ? value : [value]) query.append(key, scalar(v))
    }
  }
  return query.size ? target + '?' + query.toString() : target
}

export async function invokeEndpoint(path: string, method: string, input: Invocation) {
  method = method.toLowerCase()
  const { app, entry, routes } = lookup(path, method)
  assertJsonEndpoint(getEndpointContract(path, method))
  const target = targetPath(path, method, input, routes)
  const headers = new Headers(input.headers)
  if (input.idempotencyKey !== undefined || entry.definition.idempotency?.required) {
    const header = entry.definition.idempotency?.headerName
    const key =
      typeof input.idempotencyKey === 'string' ? input.idempotencyKey : crypto.randomUUID()
    if (
      !header ||
      headers.has(header) ||
      !key ||
      key.length > 255 ||
      key.includes(',') ||
      hasHttpControlCharacter(key)
    )
      throw new TypeError('Invalid idempotency key.')
    headers.set(header, key)
  }
  if (input.body !== undefined) headers.set('content-type', 'application/json')
  const response = await runtimeServerFetch(app, target, {
    method: method.toUpperCase(),
    headers,
    body: JSON.stringify(input.body),
    signal: input.signal,
    redirect: 'manual',
  })
  const { status, ok } = response
  const text = await response.text()
  if (text && !isJsonMediaType(response.headers.get('content-type') ?? ''))
    throw new TypeError('Expected a JSON response.')
  return {
    status,
    ok,
    headers: response.headers,
    body: text ? (JSON.parse(text) as unknown) : undefined,
  }
}
