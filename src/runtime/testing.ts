import { Ajv2020 } from 'ajv/dist/2020.js'
import addFormats from 'ajv-formats'
import { isJsonMediaType } from './response'
import {
  assertWireContract,
  responseContracts,
  type WireContract,
  type WireRoute,
  type WireResponse,
  type SchemaValue,
  type WireInput,
} from './external'

type OptionalNames<S> = S extends { optionalHeaders: readonly (infer K)[] } ? K : never
type HeaderValues<S extends WireResponse> = {
  [K in keyof S['headers'] as K extends OptionalNames<S> ? never : K]: SchemaValue<S['headers'][K]>
} & {
  [K in keyof S['headers'] as K extends OptionalNames<S> ? K : never]?: SchemaValue<S['headers'][K]>
}
type MockResponse<S extends WireResponse> = S extends WireResponse
  ? { status: S['status']; media?: S['media'] } & (S extends { schema: infer V }
      ? { body: SchemaValue<V> }
      : { body?: never }) &
      (keyof S['headers'] extends never
        ? { headers?: never }
        : {} extends HeaderValues<S>
          ? { headers?: HeaderValues<S> }
          : { headers: HeaderValues<S> })
  : never
type RawInput = {
  params: Record<string, string>
  query: URLSearchParams
  headers: Headers
  body: unknown
}
type Reply = { status: number; media?: string; headers?: object; body?: unknown }
type Choice<T> =
  | { response: T; resolve?: never }
  | { response?: never; resolve: (input: RawInput) => T | Promise<T> }
type Conditions = { params?: unknown; query?: unknown; headers?: unknown; body?: unknown }
export type EndpointMock = { route: WireRoute; options: Conditions & Choice<Reply> }
const ajv = new Ajv2020({
  strict: true,
  strictRequired: false,
  allowUnionTypes: true,
  ownProperties: true,
})
addFormats(ajv)
// Match the Crockford base32 alphabet emitted by Zod's ULID schema.
ajv.addFormat('ulid', /^[0-9A-HJKMNP-TV-Z]{26}$/i)
function validationError(schema: object, value: unknown, field: string) {
  if (!Object.keys(schema).length) throw new TypeError('Missing wire schema for ' + field)
  const check = ajv.compile(schema)
  if (!check(value)) return 'Invalid ' + field + ': ' + ajv.errorsText(check.errors)
}
async function checkResponse(route: WireRoute, response: Response, expected?: number) {
  if (expected !== undefined && expected !== response.status)
    throw new TypeError('Expected status ' + expected + ', received ' + response.status)
  const candidates = responseContracts(route, response)
  const text = await response.clone().text()
  const body: unknown = text && candidates.some((c) => c.schema) ? JSON.parse(text) : undefined
  const errors: string[] = []
  for (const candidate of candidates) {
    const error = variantError(candidate, response.headers, text.length > 0, body)
    if (!error) return response
    errors.push(error)
  }
  throw new TypeError(errors.join(' or '))
}

function variantError(contract: WireResponse, headers: Headers, hasBody: boolean, body: unknown) {
  for (const [name, schema] of Object.entries(contract.headers)) {
    const value = headers.get(name)
    if (value === null) {
      if (contract.optionalHeaders?.includes(name)) continue
      return 'Missing header ' + name
    }
    const error = validationError(schema, value, name)
    if (error) return error
  }
  if (contract.schema) {
    if (!hasBody) return 'Missing JSON body'
    return validationError(contract.schema, body, 'response body')
  }
  if (hasBody) return 'Unexpected response body'
}

export function createEndpointTesting<const C extends WireContract>(contract: C) {
  assertWireContract(contract)
  type Route = C['routes'][number]
  type Path = Route['path']
  type Method<P> = string extends Path ? string : Extract<Route, { path: P }>['method']
  type Select<P, M> = string extends Path ? Route : Extract<Route, { path: P; method: M }>
  function lookup(path: string, method: string) {
    const route = contract.routes.find((r) => r.path === path && r.method === method)
    if (!route) throw new TypeError('Unknown endpoint ' + method + ' ' + path)
    return route
  }
  function mockEndpoint<P extends Path, M extends Method<P>>(
    path: P,
    options: { method: M } & Partial<Omit<WireInput<Select<P, M>>, 'signal' | 'idempotencyKey'>> &
      Choice<MockResponse<Select<P, M>['responses'][number]>>,
  ): EndpointMock {
    if (!!options.resolve === !!options.response)
      throw new TypeError('Supply exactly one mock response or resolver')
    return {
      route: lookup(path, options.method),
      options: options as unknown as EndpointMock['options'],
    }
  }
  function assertEndpointResponse<P extends Path, M extends Method<P>>(
    path: P,
    options: {
      method: M
      response: Response
      expectedStatus?: Select<P, M>['responses'][number]['status']
    },
  ) {
    return checkResponse(lookup(path, options.method), options.response, options.expectedStatus)
  }
  async function testEndpoint<P extends Path, M extends Method<P>>(
    path: P,
    options: {
      method: M
      request: () => Promise<Response>
      expectedStatus?: Select<P, M>['responses'][number]['status']
    },
  ) {
    const route = lookup(path, options.method)
    return checkResponse(route, await options.request(), options.expectedStatus)
  }
  return { mockEndpoint, assertEndpointResponse, testEndpoint }
}

function same(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true
  if (
    !a ||
    !b ||
    typeof a !== 'object' ||
    typeof b !== 'object' ||
    Array.isArray(a) !== Array.isArray(b)
  )
    return false
  return (
    Object.keys(a).length === Object.keys(b).length &&
    Object.entries(a).every(([k, v]) => Object.hasOwn(b, k) && same(v, Reflect.get(b, k)))
  )
}
function matches(values: unknown, read: (key: string) => string[]) {
  return Object.entries(values ?? {}).every(([key, value]) =>
    same((Array.isArray(value) ? value : [value]).map(String), read(key)),
  )
}
function matchPath(template: string, path: string) {
  const parts = path.split('/')
  const segments = template.split('/')
  if (parts.length !== segments.length) return
  const params: Record<string, string> = Object.create(null)
  for (const [i, segment] of segments.entries()) {
    if (segment.startsWith(':') && parts[i])
      params[segment.slice(1)] = decodeURIComponent(parts[i]!)
    else if (segment !== parts[i]) return
  }
  return params
}
export async function resolveEndpointMock(
  mocks: readonly EndpointMock[],
  request: Request,
  unmatched: 'error' | 'bypass' = 'error',
) {
  const { pathname, searchParams: query } = new URL(request.url)
  const { headers } = request
  const contentType = headers.get('content-type')
  const nonJsonBody = request.body && contentType && !isJsonMediaType(contentType)
  let read: Promise<unknown> | undefined
  const body = () =>
    (read ??= request
      .clone()
      .text()
      .then((text) => (text ? (JSON.parse(text) as unknown) : undefined)))
  const candidates = []
  for (const mock of mocks) {
    const { route, options: o } = mock
    if (nonJsonBody || route.method !== request.method.toLowerCase()) continue
    const params = matchPath(route.path, pathname)
    if (
      !params ||
      !matches(o.params, (k) => (Object.hasOwn(params, k) ? [params[k]!] : [])) ||
      !matches(o.query, (k) => query.getAll(k)) ||
      !matches(o.headers, (k) => (headers.has(k) ? [headers.get(k)!] : []))
    )
      continue
    if (o.body !== undefined && !same(o.body, await body())) continue
    const score = [o.params, o.headers, o.query].reduce<number>(
      (n, v) => n + Object.keys(v ?? {}).length,
      Number(o.body !== undefined),
    )
    candidates.push({
      mock,
      params,
      score,
      staticCount: route.path.split('/').filter((v) => !v.startsWith(':')).length,
    })
  }
  candidates.sort((a, b) => b.staticCount - a.staticCount || b.score - a.score)
  const [first, second] = candidates
  if (!first) {
    if (unmatched === 'bypass') return
    throw new TypeError('Unmatched endpoint mock: ' + request.method + ' ' + pathname)
  }
  if (second && second.staticCount === first.staticCount && second.score === first.score)
    throw new TypeError('Ambiguous endpoint mocks')
  const { route, options } = first.mock
  const reply = options.resolve
    ? await options.resolve({ params: first.params, headers, query, body: await body() })
    : options.response
  const responseHeaders = new Headers(reply.headers as HeadersInit)
  const media = reply.media ?? route.responses.find((r) => r.status === reply.status)?.media
  if (media && !responseHeaders.has('content-type')) responseHeaders.set('content-type', media)
  const response = new Response(JSON.stringify(reply.body), {
    status: reply.status,
    headers: responseHeaders,
  })
  return checkResponse(route, response)
}
