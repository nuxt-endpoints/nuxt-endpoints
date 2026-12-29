import { createEndpointRequest } from './client'
import { isReservedEndpointName, isValidEndpointName } from './endpoint-name'

export type WireResponse = {
  status: number
  media?: string
  schema?: object
  headers: Record<string, object>
  optionalHeaders?: readonly string[]
}
export type WireRoute = {
  path: string
  method: string
  name?: string
  input: Record<string, { schema: object; required: boolean }>
  responses: readonly WireResponse[]
  idempotency?: { headerName: string; required: boolean }
}
export type WireContract = { format: 1; fingerprint: string; routes: readonly WireRoute[] }
type SchemaMember<S, T> = T extends string ? SchemaValue<Omit<S, 'type'> & { type: T }> : never
export type SchemaValue<S> = S extends { const: infer V }
  ? V
  : S extends { enum: readonly (infer V)[] }
    ? V
    : S extends { anyOf: readonly (infer V)[] } | { oneOf: readonly (infer V)[] }
      ? SchemaValue<V>
      : S extends { type: readonly (infer T)[] }
        ? SchemaMember<S, T>
        : S extends { type: 'string' }
          ? string
          : S extends { type: 'integer' | 'number' }
            ? number
            : S extends { type: 'boolean' }
              ? boolean
              : S extends { type: 'null' }
                ? null
                : S extends { type: 'array'; items: infer T }
                  ? SchemaValue<T>[]
                  : S extends { type: 'object'; properties: infer P }
                    ? ObjectValue<P, S extends { required: readonly (infer K)[] } ? K : never>
                    : S extends { type: 'object' }
                      ? Record<string, unknown>
                      : unknown

type ObjectValue<P, K> = {
  -readonly [F in keyof P as F extends K ? F : never]: SchemaValue<P[F]>
} & { -readonly [F in keyof P as F extends K ? never : F]?: SchemaValue<P[F]> }
export type WireInput<R extends WireRoute, I extends WireRoute['input'] = R['input']> = {
  [K in keyof I as I[K]['required'] extends true ? K : never]: SchemaValue<I[K]['schema']>
} & {
  [K in keyof I as I[K]['required'] extends true ? never : K]?: SchemaValue<I[K]['schema']>
} & (R extends { idempotency: object } ? { idempotencyKey?: true | string } : {}) & {
    signal?: AbortSignal
  }
type WireResult<S extends WireResponse> = S extends WireResponse
  ? {
      status: S['status']
      ok: `${S['status']}` extends `2${string}` ? true : false
      headers: Headers
      body: S extends { schema: infer V } ? SchemaValue<V> : undefined
    }
  : never
type Call<R extends WireRoute> = PromiseLike<WireResult<R['responses'][number]>> & {
  raw(): Promise<Response>
}
type ExternalClient<R extends WireRoute> = (<
  P extends R['path'],
  M extends Extract<R, { path: P }>['method'],
>(
  path: P,
  options: { method: M } & WireInput<Extract<R, { path: P; method: M }>>,
) => Call<Extract<R, { path: P; method: M }>>) & {
  [T in R as T extends { name: infer N extends string } ? N : never]: (
    ...args: {} extends WireInput<T> ? [input?: WireInput<T>] : [input: WireInput<T>]
  ) => Call<T>
}

function mediaType(value: string | null) {
  return value?.split(';', 1)[0]?.trim().toLowerCase()
}

export function responseContracts(route: WireRoute, response: Response) {
  const media = mediaType(response.headers.get('content-type'))
  const candidates = route.responses.filter((r) => r.status === response.status)
  if (!candidates.length) throw new TypeError('Undeclared HTTP status ' + response.status)
  const matches = candidates.filter((r) => !r.media || mediaType(r.media) === media)
  if (!matches.length) throw new TypeError('Unexpected Content-Type for HTTP ' + response.status)
  return matches
}
function responseContract(route: WireRoute, response: Response) {
  return responseContracts(route, response)[0]!
}
export function assertWireContract(contract: WireContract) {
  if (
    contract.format !== 1 ||
    !Array.isArray(contract.routes) ||
    !/^[a-f0-9]{64}$/.test(contract.fingerprint)
  )
    throw new TypeError('Unsupported endpoint contract')
}
function scalar(v: unknown) {
  if (
    typeof v === 'string' ||
    typeof v === 'boolean' ||
    (typeof v === 'number' && Number.isFinite(v))
  )
    return String(v)
  throw new TypeError('Expected scalar wire value')
}

export function createExternalEndpointClient<const C extends WireContract>(options: {
  contract: C
  baseURL: string
  headers?: () => HeadersInit | Promise<HeadersInit>
  fetch?: typeof fetch
}): ExternalClient<C['routes'][number]> {
  assertWireContract(options.contract)
  const base = new URL(options.baseURL)
  if (
    !/^https?:$/.test(base.protocol) ||
    base.search ||
    base.hash ||
    base.username ||
    base.password
  )
    throw new TypeError('Invalid trusted base URL')
  const prefix = base.pathname.replace(/\/$/, '')
  const routes = new Map(options.contract.routes.map((r) => [r.method + ' ' + r.path, r]))
  function client(path: string, input: Record<string, unknown>) {
    const route = routes.get(String(input.method) + ' ' + path)
    if (!route) throw new TypeError('Unknown external endpoint')
    const declared = (
      route.input.headers?.schema as { properties?: Record<string, unknown> } | undefined
    )?.properties
    const allowed = new Set(Object.keys(declared ?? {}).map((k) => k.toLowerCase()))
    // Dispatch is lazy. Keep the exact header snapshot that passed the allowlist.
    const requestHeaders = new Headers(input.headers as HeadersInit)
    for (const name of requestHeaders.keys())
      if (!allowed.has(name)) throw new TypeError('Undeclared request header: ' + name)
    for (const key of ['body', 'params', 'query'])
      if (input[key] !== undefined && !Object.hasOwn(route.input, key))
        throw new TypeError('Undeclared request option: ' + key)
    const raw = async (resolved: string, init: Record<string, unknown>) => {
      if (
        !/^\/(?!\/)/.test(resolved) ||
        /%(?:2f|5c|25)|[?#\\\\]/i.test(resolved) ||
        resolved.includes('//')
      )
        throw new TypeError('Unsafe endpoint path')
      const url = new URL(prefix + resolved, base)
      if (url.origin !== base.origin || url.pathname !== prefix + resolved)
        throw new TypeError('Unsafe endpoint path')
      for (const [key, value] of Object.entries(init.query ?? {})) {
        if (value !== undefined)
          for (const v of Array.isArray(value) ? value : [value])
            url.searchParams.append(key, scalar(v))
      }
      const headers = new Headers(init.headers as HeadersInit)
      const extra = new Headers(await options.headers?.())
      if (route.idempotency && extra.has(route.idempotency.headerName))
        throw new TypeError('Set the reserved idempotency header with idempotencyKey')
      extra.forEach((v, k) => headers.set(k, v))
      if (init.body !== undefined) headers.set('content-type', 'application/json')
      const response = await (options.fetch ?? fetch)(url, {
        method: route.method.toUpperCase(),
        body: JSON.stringify(init.body),
        headers,
        signal: init.signal as AbortSignal | undefined,
        redirect: 'error',
        credentials: 'omit',
      })
      try {
        responseContract(route, response)
      } catch (error) {
        await response.body?.cancel()
        throw error
      }
      return {
        status: response.status,
        statusText: response.statusText,
        ok: response.ok,
        headers: response.headers,
        _data: response.body,
      }
    }
    const request = createEndpointRequest(
      { ...route, method: route.method as Parameters<typeof createEndpointRequest>[0]['method'] },
      { ...input, headers: requestHeaders },
      {
        fetcher: Object.assign(
          async () => {
            throw new Error('Raw fetch required')
          },
          { raw },
        ),
      },
    )
    let response: Promise<Response> | undefined
    const send = () => (response ??= request.raw())
    const read = async () => {
      const res = (await send()).clone()
      const { status, ok, headers } = res
      return {
        status,
        ok,
        headers,
        body: responseContract(route, res).schema ? ((await res.json()) as unknown) : undefined,
      }
    }
    let result: ReturnType<typeof read> | undefined
    return {
      // oxlint-disable-next-line unicorn/no-thenable -- Like the in-app client, dispatch lazily.
      then(
        resolve: Parameters<Promise<unknown>['then']>[0],
        reject: Parameters<Promise<unknown>['then']>[1],
      ) {
        return (result ??= read()).then(resolve, reject)
      },
      raw: async () => (await send()).clone(),
    }
  }
  for (const route of routes.values()) {
    if (!route.name) continue
    if (!isValidEndpointName(route.name) || isReservedEndpointName(route.name))
      throw new TypeError('Invalid endpoint alias')
    Object.defineProperty(client, route.name, {
      value: (input = {}) => client(route.path, { ...input, method: route.method }),
    })
  }
  return client as unknown as ExternalClient<C['routes'][number]>
}
