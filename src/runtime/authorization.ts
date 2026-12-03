import type {
  EndpointDefinition,
  EndpointResponseStatus,
  EndpointResponder,
  HandlerReturn,
  HasEndpointResponses,
  NormalizeResponses,
  ResponseBodyForStatus,
  StatusNumber,
} from './contract'
import { createRuntimeError, getRuntimeErrorStatus } from './platform'
import type { RuntimeEvent } from './platform'
import { createResponse } from './response'
import type { ResponseOptions, StatusResponse } from './response'

declare const approvalBrand: unique symbol
declare const authorizedResponseBrand: unique symbol

export type Approval<PolicyId extends string, Payload = unknown> = {
  readonly [approvalBrand]: PolicyId
  readonly payload: Readonly<Payload>
}

type AuthorizedResponse<Id extends string, Status extends number, Body> = StatusResponse<
  Status,
  Body
> & { readonly [authorizedResponseBrand]: Id }

export type AuthorizationRequest = {
  readonly event: RuntimeEvent
  readonly request: Request
}

export type ExplicitAuthorizationRequest<Context = unknown> = AuthorizationRequest & {
  readonly authorizationContext: Context
}

export type AuthorizationDecision<Value> =
  | { readonly allow: true; readonly value: Value }
  | { readonly allow: false }

type MaybePromise<Value> = Value | Promise<Value>

export type AuthorizationOpenApi = {
  /** Public explanation of the policy and its denial conditions. */
  description?: string
  http?: {
    /** Scheme names can also refer to components registered in the application document. */
    security?: readonly Readonly<Record<string, readonly string[]>>[]
    securitySchemes?: Readonly<Record<string, Record<string, unknown>>>
  }
}

export type AutomaticPolicy<Id extends string, Context> = {
  readonly kind: 'automatic'
  readonly id: Id
  readonly openApi?: AuthorizationOpenApi
  readonly evaluate: (request: AuthorizationRequest) => MaybePromise<AuthorizationDecision<Context>>
}

export type ExplicitPolicy<Id extends string, Input, Payload, Context = unknown> = {
  readonly kind: 'explicit'
  readonly id: Id
  readonly openApi?: AuthorizationOpenApi
  readonly evaluate: (
    request: ExplicitAuthorizationRequest<Context>,
    input: Input,
  ) => MaybePromise<AuthorizationDecision<Payload>>
}

type AnyAutomaticPolicy = AutomaticPolicy<string, unknown>
type AnyExplicitPolicy = ExplicitPolicy<string, never, unknown, never>

export type EndpointAuthorization =
  | 'public'
  | {
      readonly automatic: AnyAutomaticPolicy
      readonly explicit?: AnyExplicitPolicy
    }
  | {
      readonly automatic?: AnyAutomaticPolicy
      readonly explicit: AnyExplicitPolicy
    }

type GrantedValue<Decision> = Extract<Decision, { allow: true; value: unknown }>['value']

export function defineAutomaticPolicy<
  const Id extends string,
  Decision extends AuthorizationDecision<unknown>,
>(
  policy: Omit<AutomaticPolicy<Id, unknown>, 'kind' | 'evaluate'> & {
    evaluate: (request: AuthorizationRequest) => MaybePromise<Decision>
  },
): AutomaticPolicy<Id, GrantedValue<Decision>> {
  return Object.freeze({ ...policy, kind: 'automatic' }) as AutomaticPolicy<
    Id,
    GrantedValue<Decision>
  >
}

export function defineExplicitPolicy<
  const Id extends string,
  Input,
  Decision extends AuthorizationDecision<unknown>,
  Context = unknown,
>(
  policy: Omit<ExplicitPolicy<Id, Input, unknown, Context>, 'kind' | 'evaluate'> & {
    /** Infer the evaluator context from this automatic policy's successful value. */
    contextFrom?: AutomaticPolicy<string, Context>
    evaluate: (
      request: ExplicitAuthorizationRequest<Context>,
      input: Input,
    ) => MaybePromise<Decision>
  },
): ExplicitPolicy<Id, Input, GrantedValue<Decision>, Context> {
  const { contextFrom: _contextFrom, ...definition } = policy
  return Object.freeze({ ...definition, kind: 'explicit' }) as ExplicitPolicy<
    Id,
    Input,
    GrantedValue<Decision>,
    Context
  >
}

/** A detached approval for unit tests of domain functions. */
export function createTestApproval<Id extends string, Input, Payload, Context>(
  _policy: ExplicitPolicy<Id, Input, Payload, Context>,
  payload: NoInfer<Payload>,
): Approval<Id, Payload> {
  return makeApproval(payload)
}

type AutomaticContext<Auth> = Auth extends { automatic: AutomaticPolicy<string, infer Context> }
  ? Context
  : undefined

type RequiredExplicitPolicy<Auth> = Auth extends {
  explicit: infer Policy extends AnyExplicitPolicy
}
  ? Policy
  : never

type PolicyContext<Policy extends AnyExplicitPolicy> = Parameters<
  Policy['evaluate']
>[0]['authorizationContext']

type PossibleExplicitPolicy<Auth> = Auth extends object
  ? 'explicit' extends keyof Auth
    ? NonNullable<Auth['explicit']>
    : never
  : never

type UnknownAuthorizationKeys<Auth> = Auth extends object
  ? Exclude<keyof Auth, 'automatic' | 'explicit'>
  : never

/** If any variant can declare an explicit policy, every variant must supply one
 * and the route must provide the context its evaluator expects. */
type ExplicitPolicyConstraint<Auth> = [PossibleExplicitPolicy<Auth>] extends [never]
  ? unknown
  : [Auth] extends [{ explicit: AnyExplicitPolicy }]
    ? [AutomaticContext<Auth>] extends [PolicyContext<RequiredExplicitPolicy<Auth>>]
      ? unknown
      : {
          authorization: {
            explicit: ExplicitPolicy<string, never, unknown, AutomaticContext<Auth>>
          }
        }
    : never

export type AuthorizationDeclarationConstraint<Auth> = [UnknownAuthorizationKeys<Auth>] extends [
  never,
]
  ? ExplicitPolicyConstraint<Auth>
  : never

type PolicyInput<Policy extends AnyExplicitPolicy> = Parameters<Policy['evaluate']>[1]
type PolicyPayload<Policy extends AnyExplicitPolicy> = GrantedValue<
  Awaited<ReturnType<Policy['evaluate']>>
>

export type EndpointAuthorizationFields<Definition extends EndpointDefinition> =
  (Definition extends { authorization: { automatic: AnyAutomaticPolicy } }
    ? { readonly authorizationContext: AutomaticContext<Definition['authorization']> }
    : {}) &
    (Definition extends { authorization: { explicit: infer Policy extends AnyExplicitPolicy } }
      ? {
          readonly authorize: (
            input: PolicyInput<Policy>,
          ) => Promise<Approval<Policy['id'], PolicyPayload<Policy>>>
        }
      : {})

type ErrorStatusString = `${4 | 5}${Digit}${Digit}`
type Digit = 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9
type ParseStatus<T> = T extends `${infer Status extends number}` ? Status : never
type ErrorStatus = ParseStatus<ErrorStatusString>

const redirectStatuses = [301, 302, 303, 307, 308] as const
type RedirectStatus = (typeof redirectStatuses)[number]

type OptionalApprovalStatus<Responses> = {
  [Status in keyof Responses]: Responses[Status] extends { body: unknown; approval: 'optional' }
    ? Extract<StatusNumber<Status>, RedirectStatus>
    : never
}[keyof Responses]

export type ResponseApprovalConstraint<Auth, Responses> = {
  [Status in keyof Responses]: 'approval' extends keyof Responses[Status]
    ? [Auth] extends [{ explicit: AnyExplicitPolicy }]
      ? StatusNumber<Status> extends RedirectStatus
        ? { body: unknown; approval?: 'optional' }
        : never
      : never
    : unknown
}

type AvailableStatus<Definition extends EndpointDefinition> =
  HasEndpointResponses<Definition> extends true ? EndpointResponseStatus<Definition> : number

type ApprovalOptions<Policy extends AnyExplicitPolicy> = ResponseOptions & {
  approval: Approval<Policy['id'], PolicyPayload<Policy>>
}

type ResponseBody<Definition extends EndpointDefinition, Status extends number> =
  HasEndpointResponses<Definition> extends true
    ? ResponseBodyForStatus<NormalizeResponses<Definition>, Status>
    : unknown

type ApprovalResponder<Definition extends EndpointDefinition, Policy extends AnyExplicitPolicy> = (<
  const Status extends AvailableStatus<Definition>,
  const Body extends ResponseBody<Definition, NoInfer<Status>>,
>(
  status: Status,
  body: Body,
  options: ApprovalOptions<Policy>,
) => AuthorizedResponse<Policy['id'], Status, Body>) &
  (<
    const Status extends AvailableStatus<Definition>,
    const Body extends ResponseBody<Definition, NoInfer<Status>>,
  >(
    status: Status,
    body: Body,
    ...options: [Status] extends [
      ErrorStatus | OptionalApprovalStatus<NormalizeResponses<Definition>>,
    ]
      ? [options?: ResponseOptions]
      : [options: ApprovalOptions<Policy>]
  ) => ApprovalBoundReturn<Definition, Policy, Status, Body>)

type ApprovalBoundReturn<
  Definition extends EndpointDefinition,
  Policy extends AnyExplicitPolicy,
  Status extends number,
  Body,
> = Status extends ErrorStatus | OptionalApprovalStatus<NormalizeResponses<Definition>>
  ? StatusResponse<Status, Body>
  : AuthorizedResponse<Policy['id'], Status, Body>

type AuthorizationHandlerReturn<
  Definition extends EndpointDefinition,
  Policy extends AnyExplicitPolicy,
> =
  HasEndpointResponses<Definition> extends true
    ? {
        [Status in EndpointResponseStatus<Definition>]: ApprovalBoundReturn<
          Definition,
          Policy,
          Status,
          ResponseBody<Definition, Status>
        >
      }[EndpointResponseStatus<Definition>]
    : AuthorizedResponse<Policy['id'], number, unknown> | StatusResponse<ErrorStatus, unknown>

export type EndpointRouteResponder<Definition extends EndpointDefinition> = Definition extends {
  authorization: { explicit: infer Policy extends AnyExplicitPolicy }
}
  ? ApprovalResponder<Definition, Policy>
  : EndpointResponder<Definition>

export type EndpointRouteHandlerReturn<Definition extends EndpointDefinition> = Definition extends {
  authorization: { explicit: infer Policy extends AnyExplicitPolicy }
}
  ? AuthorizationHandlerReturn<Definition, Policy>
  : HandlerReturn<Definition>

export function optionalApprovalStatuses(definition: EndpointDefinition): number[] {
  const optional: number[] = []
  for (const [key, response] of Object.entries(definition.responses ?? {})) {
    if (!('approval' in response)) continue
    const status = redirectStatuses.find((code) => String(code) === key)
    if (
      !status ||
      !('body' in response) ||
      'media' in response ||
      response.approval !== 'optional' ||
      !definition.authorization ||
      definition.authorization === 'public' ||
      !definition.authorization.explicit
    ) {
      throw new TypeError(
        `Response ${key}: approval can only be 'optional' on a declared 301, 302, 303, 307 or 308 body response with an explicit policy.`,
      )
    }
    optional.push(status)
  }
  return optional
}

export function normalizeEndpointAuthorization(
  authorization: EndpointAuthorization | undefined,
): EndpointAuthorization | undefined {
  if (authorization === undefined || authorization === 'public') return authorization
  if (!authorization || typeof authorization !== 'object' || Array.isArray(authorization)) {
    throw new TypeError(
      'Endpoint authorization must be "public" or declare an automatic or explicit policy.',
    )
  }
  const unknown = Object.keys(authorization).find(
    (key) => key !== 'automatic' && key !== 'explicit',
  )
  if (unknown !== undefined) {
    throw new TypeError(`Unknown endpoint authorization option "${unknown}".`)
  }
  const { automatic, explicit } = authorization
  const policies = { automatic, explicit }
  for (const kind of ['automatic', 'explicit'] as const) {
    const policy = policies[kind]
    if (policy === undefined) continue
    if (
      !policy ||
      policy.kind !== kind ||
      typeof policy.id !== 'string' ||
      !policy.id.trim() ||
      typeof policy.evaluate !== 'function'
    ) {
      throw new TypeError(
        `Endpoint authorization.${kind} must be a ${kind} policy with an ID and evaluator.`,
      )
    }
  }
  if (explicit) return Object.freeze({ automatic, explicit })
  if (automatic) return Object.freeze({ automatic })
  throw new TypeError('Endpoint authorization must declare an automatic or explicit policy.')
}

function deny(): never {
  throw createRuntimeError({ statusCode: 403, statusMessage: 'Forbidden' })
}

export function throwAuthorizationContractError(message: string): never {
  throw createRuntimeError({
    statusCode: 500,
    statusMessage: 'Authorization Contract Error',
    data: { message },
  })
}

function makeApproval<Id extends string, Payload>(payload: Payload): Approval<Id, Payload> {
  return Object.freeze({ payload }) as Approval<Id, Payload>
}

export async function prepareAuthorization(
  authorization: Exclude<EndpointAuthorization, 'public'>,
  request: AuthorizationRequest,
  optionalStatuses: readonly number[],
) {
  const automatic = authorization.automatic
  let authorizationContext: unknown
  if (automatic) {
    const decision = await automatic.evaluate(request)
    if (decision?.allow !== true) deny()
    authorizationContext = decision.value
  }
  const explicit = authorization.explicit as
    | ExplicitPolicy<string, unknown, unknown, unknown>
    | undefined
  if (!explicit) return { fields: { authorizationContext } }

  const approvals = new WeakSet<object>()
  const responses = new WeakSet<object>()
  const boundRequest = Object.freeze({ ...request, authorizationContext })

  const authorize = async (input: unknown) => {
    const decision = await explicit.evaluate(boundRequest, input)
    if (decision?.allow !== true) deny()
    const approval = makeApproval(decision.value)
    approvals.add(approval)
    return approval
  }

  const approvalOptional = (status: number) =>
    isErrorStatus(status) || optionalStatuses.includes(status)

  function respond(status: unknown, body: unknown, options?: unknown) {
    if (typeof status !== 'number' || !Number.isInteger(status) || status < 100 || status > 599) {
      return throwAuthorizationContractError(
        'Response status must be an integer between 100 and 599.',
      )
    }
    if (approvalOptional(status) && !hasApproval(options)) {
      return createResponse(status, body, options as ResponseOptions | undefined)
    }
    if (!hasApproval(options) || !approvals.has(options.approval as object))
      return throwAuthorizationContractError(
        'Approval must be issued by the current endpoint invocation.',
      )
    const response = Object.freeze(createResponse(status, body, options))
    responses.add(response)
    return response
  }

  return {
    fields: { authorizationContext, authorize, respond },
    assertHandlerResponse: (result: StatusResponse<number, unknown>, status: number) => {
      if (!responses.has(result) && !approvalOptional(status))
        throwAuthorizationContractError(
          'A successful handler result must come from the current invocation’s responder.',
        )
    },
  }
}

function hasApproval(options: unknown): options is ResponseOptions & { approval: unknown } {
  return typeof options === 'object' && options !== null && 'approval' in options
}

export function isErrorStatus(status: number): boolean {
  return Number.isInteger(status) && status >= 400 && status < 600
}

export function assertSupportedResponseBody(body: unknown): void {
  // H3 handles these directly and can replace the status selected by the contract.
  if (
    body instanceof Response ||
    body instanceof Error ||
    (body != null && typeof (body as { then?: unknown }).then === 'function')
  ) {
    throwAuthorizationContractError(
      'Protected response bodies cannot be a Response, Error, or thenable.',
    )
  }
}

export function assertAuthorizedReplay(allowed: boolean): void {
  if (!allowed) deny()
}

export function throwAuthorizationFailure(error: unknown): never {
  if (!isErrorStatus(getRuntimeErrorStatus(error)))
    return throwAuthorizationContractError('Thrown HTTP errors must have a 4xx or 5xx status.')
  throw error
}
