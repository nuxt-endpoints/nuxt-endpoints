import type { EndpointResponsesContract } from './contract'
import type { MergeResponseMaps } from './server-route-config'
import { parseValidator, type InferInput, type ValidatorSchema } from './validator'
import { createRuntimeError, defineRuntimeHandler, type RuntimeEvent } from './platform'

type Digit = 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9
type ErrorStatus = `${4 | 5}${Digit}${Digit}` extends `${infer S extends number}` ? S : never
type FailureSchemas = Readonly<Record<number, ValidatorSchema>>
export type ProviderResponses<P> = P extends ContextProviders
  ? MergeResponseMaps<P[keyof P]['responses']>
  : {}
const readValue = Symbol.for('nuxt-endpoints.read-provider')
export class ProviderFailure extends Error {
  constructor(
    readonly status: number,
    readonly body: unknown,
  ) {
    super('Endpoint middleware rejected the request')
  }
}

export function mergeProviderResponses(...maps: readonly FailureSchemas[]) {
  const merged: Record<number, ValidatorSchema> = {}
  for (const map of maps) {
    for (const [key, schema] of Object.entries(map)) {
      const status = Number(key)
      if (!/^[45]\d\d$/.test(key)) throw new TypeError('Invalid middleware failure status: ' + key)
      if (merged[status] && merged[status] !== schema)
        throw new TypeError('Conflicting middleware responses for status ' + key)
      merged[status] = schema
    }
  }
  return Object.freeze(merged)
}

export function assertCompatibleProviderResponses(
  failures: EndpointResponsesContract,
  declaredResponses: EndpointResponsesContract | undefined,
  location: string,
) {
  for (const [status, schema] of Object.entries(failures)) {
    const declared = declaredResponses?.[status]
    if (declared === undefined || declared === schema) continue
    if (
      'body' in declared &&
      declared.body === schema &&
      !declared.headers &&
      (!declared.contentType || declared.contentType === 'application/json')
    )
      continue
    throw new TypeError(`Conflicting middleware response for status ${status} in ${location}`)
  }
}

export type ContextProviders = Readonly<Record<string, EndpointMiddleware>>
export type ProvidedContext<P extends ContextProviders> = {
  readonly [K in keyof P]: Awaited<ReturnType<P[K][typeof readValue]>>
}
export type EndpointMiddleware<Value = unknown, Responses = FailureSchemas> = ((
  event: RuntimeEvent,
) => void) & {
  readonly requires: ContextProviders
  readonly responses: Responses
  readonly [readValue]: (
    event: RuntimeEvent,
    context: Readonly<Record<string, unknown>>,
  ) => Promise<Value>
}

export function defineEndpointMiddleware<
  Value,
  const P extends ContextProviders = {},
  const Responses extends FailureSchemas = {},
>(options: {
  requires?: P
  responses?: Responses & Record<Exclude<keyof Responses, ErrorStatus>, never>
  provide: (
    event: RuntimeEvent,
    dependencies: ProvidedContext<P>,
    fail: <S extends keyof Responses & ErrorStatus>(
      status: S,
      body: InferInput<Responses[NoInfer<S>]>,
    ) => never,
  ) => Value | Promise<Value>
}): EndpointMiddleware<Value, Responses & ProviderResponses<P>> {
  const { provide } = options
  const requires = Object.freeze({ ...options.requires })
  const ownResponses = Object.freeze({ ...options.responses })
  const responses = mergeProviderResponses(
    ownResponses,
    ...Object.values(requires).map((provider) => provider.responses),
  )
  const registered = new WeakMap<RuntimeEvent, Promise<Value> | undefined>()
  const middleware = defineRuntimeHandler((event) => {
    if (!registered.has(event)) registered.set(event, undefined)
  })
  return Object.freeze(
    Object.assign(middleware, {
      requires,
      responses: responses as Responses & ProviderResponses<P>,
      [readValue](event: RuntimeEvent, context: Readonly<Record<string, unknown>>) {
        if (!registered.has(event))
          throw new Error('Required endpoint middleware did not run for this request')
        let pending = registered.get(event)
        if (!pending) {
          pending = Promise.resolve().then(async () => {
            let rejection: ProviderFailure | undefined
            try {
              return await provide(event, context as ProvidedContext<P>, (status, body) => {
                rejection = new ProviderFailure(status, body)
                throw rejection
              })
            } catch (error) {
              if (
                rejection &&
                rejection === error &&
                Object.hasOwn(ownResponses, rejection.status)
              ) {
                const result = await parseValidator(
                  ownResponses[rejection.status]!,
                  rejection.body,
                ).catch(() => undefined)
                if (result?.success) throw new ProviderFailure(rejection.status, result.value)
              }
              throw createRuntimeError({
                statusCode: 500,
                statusMessage: 'Endpoint middleware failed',
              })
            }
          })
          registered.set(event, pending)
        }
        return pending
      },
    }),
  )
}

/** Compile dependency order at declaration time without executing application code. */
export function prepareProviders(providers: ContextProviders) {
  const ordered = new Set<EndpointMiddleware>()
  const visiting = new Set<EndpointMiddleware>()
  function visit(provider: EndpointMiddleware, path: string) {
    if (!provider || typeof provider[readValue] !== 'function')
      throw new TypeError('Invalid context provider at ' + path)
    if (ordered.has(provider)) return
    if (visiting.has(provider)) throw new TypeError('Circular context dependency at ' + path)
    visiting.add(provider)
    for (const [key, dependency] of Object.entries(provider.requires))
      visit(dependency, path + '.' + key)
    visiting.delete(provider)
    ordered.add(provider)
  }
  const roots = Object.freeze({ ...providers })
  for (const [key, provider] of Object.entries(roots)) visit(provider, key)
  return async (event: RuntimeEvent) => {
    const values = new Map<EndpointMiddleware, unknown>()
    const select = (dependencies: ContextProviders) =>
      Object.freeze(
        Object.fromEntries(
          Object.entries(dependencies).map(([key, provider]) => [key, values.get(provider)]),
        ),
      )
    for (const provider of ordered)
      values.set(provider, await provider[readValue](event, select(provider.requires)))
    return select(roots)
  }
}
