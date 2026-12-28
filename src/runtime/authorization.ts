import {
  prepareProviders,
  type ContextProviders,
  type ProvidedContext,
} from './endpoint-middleware'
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

type PolicyRequest<P extends ContextProviders> = AuthorizationRequest & {
  readonly context: ProvidedContext<P>
}
type Guard<P extends ContextProviders> = (args: PolicyRequest<P>) => MaybePromise<boolean>
type Approve<P extends ContextProviders, Input, Payload> = (
  args: PolicyRequest<P> & { readonly input: Input },
) => MaybePromise<AuthorizationDecision<Payload>>

const policyBrand = Symbol.for('nuxt-endpoints.policy')
type PolicyBase<Id extends string, P extends ContextProviders> = {
  readonly [policyBrand]: object
  readonly id: Id
  readonly openApi?: AuthorizationOpenApi
  readonly requires: P
  readonly resolveContext: ReturnType<typeof prepareProviders>
}
type PolicyOptions<Id extends string, P extends ContextProviders> = {
  id: Id
  requires?: P
  openApi?: AuthorizationOpenApi
}
type PolicyWithApproval = PolicyBase<string, ContextProviders> & {
  approve: (args: never) => MaybePromise<AuthorizationDecision<unknown>>
}
type RuntimeGuard = (args: never) => MaybePromise<boolean>
export type EndpointAuthorization =
  | 'public'
  | (PolicyBase<string, ContextProviders> & { guard: RuntimeGuard; approve?: never })
  | (PolicyWithApproval & { guard?: RuntimeGuard })
type GrantedValue<D> = Extract<D, { allow: true; value: unknown }>['value']
export const allow = <Value>(value: Value) => ({ allow: true as const, value })
export const deny = () => ({ allow: false as const })

type ApprovalPolicyOptions<Id extends string, P extends ContextProviders, Input, D> = PolicyOptions<
  Id,
  P
> & {
  guard?: Guard<P>
  approve: (args: PolicyRequest<P> & { input: Input }) => MaybePromise<D>
}
type ApprovalPolicy<Id extends string, P extends ContextProviders, Input, D> = PolicyBase<Id, P> & {
  approve: Approve<P, Input, GrantedValue<D>>
  guard?: Guard<P>
}
interface PolicyBuilder<Input> {
  <
    const Id extends string,
    const P extends ContextProviders = {},
    D extends AuthorizationDecision<unknown> = AuthorizationDecision<unknown>,
  >(
    options: ApprovalPolicyOptions<Id, P, Input, D>,
  ): ApprovalPolicy<Id, P, Input, D>
}

export function definePolicy<Input>(): PolicyBuilder<Input>
export function definePolicy<const Id extends string, const P extends ContextProviders = {}>(
  options: PolicyOptions<Id, P> & { guard: Guard<P>; approve?: never },
): PolicyBase<Id, P> & { guard: Guard<P> }
export function definePolicy<
  const Id extends string,
  Input = void,
  const P extends ContextProviders = {},
  D extends AuthorizationDecision<unknown> = AuthorizationDecision<unknown>,
>(options: ApprovalPolicyOptions<Id, P, Input, D>): ApprovalPolicy<Id, P, Input, D>
export function definePolicy(
  options?: PolicyOptions<string, ContextProviders> & {
    guard?: (args: never) => unknown
    approve?: (args: never) => unknown
  },
): unknown {
  if (arguments.length === 0) return definePolicy
  if (!options) throw new TypeError('Expected a policy definition')
  const { id, guard, approve, openApi } = options
  const unknownKey = Object.keys(options).find(
    (key) => !['id', 'guard', 'approve', 'requires', 'openApi'].includes(key),
  )
  if (unknownKey) throw new TypeError('Unknown policy option: ' + unknownKey)
  if (
    !id?.trim() ||
    (!guard && !approve) ||
    (guard !== undefined && typeof guard !== 'function') ||
    (approve !== undefined && typeof approve !== 'function')
  )
    throw new TypeError('definePolicy requires an ID and a guard or approve callback')
  const requires = Object.freeze({ ...options.requires })
  const policy = {
    id,
    guard,
    approve,
    openApi,
    requires,
    resolveContext: prepareProviders(requires),
  }
  return Object.freeze(Object.defineProperty(policy, policyBrand, { value: policy }))
}

type PolicyPayload<P extends PolicyWithApproval> = GrantedValue<Awaited<ReturnType<P['approve']>>>
type PolicyInput<P extends PolicyWithApproval> = Parameters<P['approve']>[0] extends {
  input: infer I
}
  ? I
  : never

export function createTestApproval<P extends PolicyWithApproval>(
  _policy: P,
  payload: NoInfer<PolicyPayload<P>>,
): Approval<P['id'], PolicyPayload<P>> {
  return makeApproval(payload)
}

export type AuthorizationDeclarationConstraint<Auth> = [Extract<Auth, PolicyWithApproval>] extends [
  never,
]
  ? unknown
  : [Auth] extends [PolicyWithApproval]
    ? unknown
    : never

export type EndpointAuthorizationFields<D extends EndpointDefinition> = D extends {
  authorization: infer P extends PolicyWithApproval
}
  ? {
      readonly authorize: (
        ...args: [PolicyInput<P>] extends [void] ? [] : [input: PolicyInput<P>]
      ) => Promise<Approval<P['id'], PolicyPayload<P>>>
    }
  : {}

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
    ? [Auth] extends [PolicyWithApproval]
      ? StatusNumber<Status> extends RedirectStatus
        ? { body: unknown; approval?: 'optional' }
        : never
      : never
    : unknown
}

type AvailableStatus<Definition extends EndpointDefinition> =
  HasEndpointResponses<Definition> extends true ? EndpointResponseStatus<Definition> : number

type ApprovalOptions<Policy extends PolicyWithApproval> = ResponseOptions & {
  approval: Approval<Policy['id'], PolicyPayload<Policy>>
}

type ResponseBody<Definition extends EndpointDefinition, Status extends number> =
  HasEndpointResponses<Definition> extends true
    ? ResponseBodyForStatus<NormalizeResponses<Definition>, Status>
    : unknown

type ApprovalResponder<
  Definition extends EndpointDefinition,
  Policy extends PolicyWithApproval,
> = (<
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
  Policy extends PolicyWithApproval,
  Status extends number,
  Body,
> = Status extends ErrorStatus | OptionalApprovalStatus<NormalizeResponses<Definition>>
  ? StatusResponse<Status, Body>
  : AuthorizedResponse<Policy['id'], Status, Body>

type AuthorizationHandlerReturn<
  Definition extends EndpointDefinition,
  Policy extends PolicyWithApproval,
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
  authorization: infer Policy extends PolicyWithApproval
}
  ? ApprovalResponder<Definition, Policy>
  : EndpointResponder<Definition>

export type EndpointRouteHandlerReturn<Definition extends EndpointDefinition> = Definition extends {
  authorization: infer Policy extends PolicyWithApproval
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
      !definition.authorization.approve
    ) {
      throw new TypeError(
        `Response ${key}: approval can only be 'optional' on a declared 301, 302, 303, 307 or 308 body response with an approval policy.`,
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
  if (authorization?.[policyBrand] !== authorization)
    throw new TypeError(
      'Endpoint authorization must be "public" or a policy returned by definePolicy',
    )
  return authorization
}

// Only normalize policy denials. An application can throw its own 403 with
// a different body and headers.
const denials = new WeakSet<Error>()
export function isPolicyDenial(error: unknown) {
  return error instanceof Error && denials.has(error)
}

function rejectAuthorization(): never {
  const error = createRuntimeError({ statusCode: 403, statusMessage: 'Forbidden' })
  denials.add(error)
  throw error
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
  // Only guard dependencies are needed before replay. An approval-only policy
  // may resolve its providers lazily at the transaction's authorization point.
  const resolve = () => authorization.resolveContext(request.event)
  const context = authorization.guard ? await resolve() : undefined
  if (authorization.guard && (await authorization.guard({ ...request, context } as never)) !== true)
    rejectAuthorization()
  if (!authorization.approve) return { fields: {} }

  const approve = authorization.approve
  const approvals = new WeakSet<object>()
  const responses = new WeakSet<object>()
  const authorize = async (input?: unknown) => {
    const decision = await approve({
      ...request,
      context: context ?? (await resolve()),
      input,
    } as never)
    if (decision?.allow !== true) rejectAuthorization()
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
    fields: { authorize, respond },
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
  if (!allowed) rejectAuthorization()
}

export function throwAuthorizationFailure(error: unknown): never {
  if (!isErrorStatus(getRuntimeErrorStatus(error)))
    return throwAuthorizationContractError('Thrown HTTP errors must have a 4xx or 5xx status.')
  throw error
}
