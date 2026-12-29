import { streamMetadata, isValidatedStream } from './sse-server'
import { ProviderFailure } from './endpoint-middleware'
import {
  throwAuthorizationContractError,
  assertSupportedResponseBody,
  isErrorStatus,
  prepareAuthorization,
  optionalApprovalStatuses,
  throwAuthorizationFailure,
  isPolicyDenial,
  normalizeEndpointAuthorization,
} from './authorization'
import type {
  CapturedEndpointHandler,
  DeepReadonly,
  EndpointBodyMediaTypeMap,
  EndpointContext,
  EndpointDefinition,
  EndpointIdempotencyMetadata,
  EndpointResponsesContract,
  EndpointSuccessBody,
  HandlerReturn,
  HasEndpointResponses,
  IsSuccessStatus,
  MediaResponseContract,
  ResponseContract,
  UnknownIfNever,
  WidenCapturedReturn,
  NormalizeEndpointIdempotencyInput,
} from './contract'
import {
  formDataToPlainObject,
  isBodyMediaTypeMap,
  normalizeBodyContentType,
  validateBodyMediaTypeMapDefinition,
} from './body-media-type'
import {
  idempotencyRouteContractForbiddenOptionKeys,
  idempotencyRuntimeOptionKeys,
  validateIdempotencyTtl,
} from './idempotency'
import {
  createRuntimeError,
  defineRuntimeHandler,
  getRuntimeParams,
  getRuntimeQuery,
  getRuntimeRequestHeaders,
  getRuntimeResponseHeader,
  getRuntimeWebRequest,
  readRuntimeBinaryBody,
  readRuntimeBody,
  readRuntimeFormData,
  readRuntimeTextBody,
  setRuntimeResponseHeaders,
  setRuntimeResponseStatus,
} from './platform'
import type { RuntimeEvent } from './platform'
import { createIdempotencyInterceptor } from './idempotency-interceptor'
import type { EndpointIdempotencyPolicy } from './idempotency-policy'
import type { IdempotencyRuntimeOptionKey, IdempotencyStorage } from './idempotency'
import { defaultIdempotencyHeaderName, isValidHttpHeaderName } from './idempotency-contract'
import { negotiateMediaType } from './accept'
import { isReservedEndpointName, isValidEndpointName } from './endpoint-name'
import {
  createResponse,
  isJsonMediaType,
  isMediaResponseContract,
  isMediaSchemaMap,
  isStatusResponse,
  mediaTypesOf,
} from './response'
import type { StatusResponse } from './response'
import type {
  EndpointHandlerNext,
  EndpointHandlerWrapper,
  EndpointRuntimeResponse,
} from './interceptor'
import type {
  EndpointRouteRuntime,
  EndpointRuntime,
  EndpointRuntimeAttachmentOptions,
} from './endpoint-runtime'
import { isValidationErrorResponse } from './validation-error'
import type {
  EndpointValidationErrorHandler,
  EndpointValidationErrorResponse,
  EndpointValidationFailure,
  EndpointValidationSource,
} from './validation-error'
import { normalizeQueryArrays, prepareQueryArrays } from './query-arrays'
import { parseValidator } from './validator'
import type { ValidationIssue, ValidatorSchema } from './validator'

export type EndpointRuntimeOptions<DEFINITION extends EndpointDefinition = EndpointDefinition> = {
  validation?: {
    response?: boolean
  }
  /**
   * Shapes the response for a request that does not match this endpoint's
   * contract. Returning nothing falls through to the application-wide hook in
   * `server/endpoints/runtime.ts`, and then to the default shape.
   */
  onValidationError?: EndpointValidationErrorHandler
  /**
   * Wraps handler execution for this endpoint, after validation. Runs inside
   * the application-wide wrapper and outside the endpoint's own idempotency
   * handling, so a replayed response still passes back through it.
   */
  wrapHandler?: EndpointHandlerWrapper<DEFINITION>
  /** Internal: route contracts obtain their fingerprint from the runtime map at startup. */
  deferIdempotencyFingerprintValidation?: boolean
}

type MaybePromise<VALUE> = VALUE | Promise<VALUE>

export type EndpointIdempotencyContext<DEFINITION extends EndpointDefinition> = Omit<
  EndpointContext<DEFINITION>,
  'respond'
>

/**
 * Sentinel authorization value meaning "handled by server middleware before
 * the endpoint idempotency interceptor."
 */
export type IdempotencyAuthorizationDelegation = 'middleware'
export type IdempotencyPublicAuthorization = 'public'
export type IdempotencyGlobalScope = 'global'

export type EndpointIdempotencyOptions<DEFINITION extends EndpointDefinition> = {
  /** @deprecated Omit this field; declaring idempotency enables the protocol. */
  enabled?: true
  // storage/scope/authorization may instead be supplied by the central policy
  // in server/endpoints/runtime.ts, so they are optional here; build-time
  // and startup validation enforce that every endpoint ends up with all three.
  storage?: (context: EndpointIdempotencyContext<DEFINITION>) => MaybePromise<IdempotencyStorage>
  scope?:
    | IdempotencyGlobalScope
    | ((context: EndpointIdempotencyContext<DEFINITION>) => MaybePromise<string>)
  authorization?:
    | IdempotencyAuthorizationDelegation
    | IdempotencyPublicAuthorization
    | ((context: EndpointIdempotencyContext<DEFINITION>) => MaybePromise<void>)
  fingerprint?: (context: EndpointIdempotencyContext<DEFINITION>) => MaybePromise<unknown>
  headerName?: string
  required?: boolean
  leaseTtlMs?: number
  replayTtlMs?: number
  replayStatuses?: readonly number[]
}

export type EndpointRouteIdentity = {
  method: string
  routeTemplate: string
}

// Re-exported so `src/runtime/index.ts` keeps importing it from here; the
// type now lives in idempotency-interceptor.ts next to the code that builds
// and consumes `IdempotencyProblem` values.
export type { IdempotencyProblem } from './idempotency-interceptor'

// Erased view of `EndpointContext<DEFINITION>` handed to idempotency
// callbacks (storage/scope/authorization/fingerprint). Exported so
// idempotency-interceptor.ts can share it without redefining the shape.
export type RuntimeIdempotencyContext = {
  event: RuntimeEvent
  params: unknown
  query: unknown
  headers: unknown
  body: unknown
  /**
   * The media type negotiated for this response, when the endpoint declares
   * any. Present because the handler can observe it and branch on it, so a
   * fingerprint that ignored it would replay one representation to a request
   * that asked for another.
   */
  responseMediaType: unknown
}

type RequestValidationIssue = {
  path?: readonly (string | number)[]
  message: string
  code?: string
}

type ParsedRequestPart =
  | { success: true; value: unknown }
  | { success: false; issues: readonly ValidationIssue[] }

type RequestValidationFailure = { success: false; failure: EndpointValidationFailure }

type BodyMediaTypeFailure = { success: false; failure: EndpointValidationFailure }

type BuildContextResult<DEFINITION extends EndpointDefinition> =
  | { success: true; context: EndpointContext<DEFINITION> }
  | RequestValidationFailure
  | BodyMediaTypeFailure

export type NormalizedEndpointIdempotencyOptions = {
  storage?: (context: RuntimeIdempotencyContext) => MaybePromise<IdempotencyStorage>
  scope?: IdempotencyGlobalScope | ((context: RuntimeIdempotencyContext) => MaybePromise<string>)
  authorization?:
    | IdempotencyAuthorizationDelegation
    | IdempotencyPublicAuthorization
    | ((context: RuntimeIdempotencyContext) => MaybePromise<void>)
  fingerprint?: (context: RuntimeIdempotencyContext) => MaybePromise<unknown>
  headerName: string
  required: boolean
  leaseTtlMs?: number
  replayTtlMs?: number
  replayStatuses: readonly number[]
}

/**
 * Records which runtime options were supplied while normalizing an endpoint.
 * Nitro startup fills the rest from the central policy (if any) and rejects
 * endpoints that still have gaps afterward.
 */
export type EndpointIdempotencyRuntimeMarker = Record<IdempotencyRuntimeOptionKey, boolean>

// Shared by module.ts (build-time detection) and server-plugin.ts (startup
// validation), which both reject hand-written normalized idempotency metadata
// that bypassed authoring normalization and therefore carries no runtime marker.
export function idempotencyMetadataWithoutRuntimeMessage(subject: string): string {
  return `[nuxt-endpoints] Idempotency metadata ${subject} has no matching server runtime policy. Declare idempotency: true in defineEndpoint() and configure server/endpoints/runtime.ts instead of writing normalized metadata directly.`
}

type HeaderNameFromOptions<OPTIONS> = OPTIONS extends { headerName: infer NAME extends string }
  ? NAME
  : typeof defaultIdempotencyHeaderName

type RequiredFromOptions<OPTIONS> = OPTIONS extends { required: infer REQUIRED extends boolean }
  ? REQUIRED
  : true

export class DefinedEndpoint<const DEFINITION extends EndpointDefinition> {
  public readonly __idempotency_runtime_marker__: false | EndpointIdempotencyRuntimeMarker
  public readonly __idempotency_fingerprint_deferred__: boolean

  constructor(
    public readonly definition: DEFINITION,
    private readonly options: EndpointRuntimeOptions = {},
    private readonly idempotencyOptions?: NormalizedEndpointIdempotencyOptions,
    idempotencyRuntimeMarker?: EndpointIdempotencyRuntimeMarker,
  ) {
    this.__idempotency_fingerprint_deferred__ =
      options.deferIdempotencyFingerprintValidation === true
    this.__idempotency_runtime_marker__ =
      idempotencyOptions !== undefined
        ? (idempotencyRuntimeMarker ?? createIdempotencyRuntimeMarker(() => false))
        : false
    this.optionalApprovalStatuses = optionalApprovalStatuses(definition)
    this.offeredMediaTypes = offeredResponseMediaTypes(definition)
    // One representation is not a negotiation: the endpoint sends what it
    // declared regardless of `Accept`, so neither the 406 nor `Vary` applies.
    this.negotiates = this.offeredMediaTypes.length > 1
  }

  private readonly optionalApprovalStatuses: readonly number[]
  private readonly offeredMediaTypes: readonly string[]
  private readonly negotiates: boolean

  // Two overloads (rather than one generic signature with a default type
  // param) because a default type param on an optional parameter defeats
  // inference from a passed argument in TypeScript's checker: calling
  // `.idempotency({ required: true })` would otherwise resolve OPTIONS to
  // the default instead of the argument.
  idempotency(): DefinedEndpoint<
    DEFINITION & {
      idempotency: EndpointIdempotencyMetadata<typeof defaultIdempotencyHeaderName, true>
    }
  >
  idempotency<const OPTIONS extends EndpointIdempotencyOptions<DEFINITION>>(
    options: OPTIONS,
  ): DefinedEndpoint<
    DEFINITION & {
      idempotency: EndpointIdempotencyMetadata<
        HeaderNameFromOptions<OPTIONS>,
        RequiredFromOptions<OPTIONS>
      >
    }
  >
  idempotency(
    options?: EndpointIdempotencyOptions<DEFINITION>,
  ): DefinedEndpoint<DEFINITION & { idempotency: EndpointIdempotencyMetadata }> {
    const normalized = normalizeIdempotencyOptions(options ?? {})
    if (!this.options.deferIdempotencyFingerprintValidation) {
      assertIdempotencyFingerprintIsDeterminable(this.definition, options)
    }
    const marker = createIdempotencyRuntimeMarker((key) => options?.[key] !== undefined)
    const definition = {
      ...this.definition,
      idempotency: {
        enabled: true as const,
        headerName: normalized.headerName,
        required: normalized.required,
      },
    }

    return new DefinedEndpoint(definition, this.options, normalized, marker)
  }

  // Single signature for the same reason as `defineEndpointHandler` below:
  // a second overload defeats the `const` capture that keeps inline literals
  // and tuples narrow, and the no-declared-responses case is handled by
  // widening in the return type instead.
  handler<
    const ACTUAL_RETURN extends DeepReadonly<HandlerReturn<DEFINITION>> = DeepReadonly<
      HandlerReturn<DEFINITION>
    >,
  >(
    handler: CapturedEndpointHandler<DEFINITION, ACTUAL_RETURN>,
  ): EndpointEventHandler<
    DEFINITION,
    HasEndpointResponses<DEFINITION> extends true
      ? ACTUAL_RETURN
      : WidenCapturedReturn<ACTUAL_RETURN>
  >
  handler(
    handler: (context: EndpointContext<DEFINITION>) => unknown,
  ): EndpointEventHandler<DEFINITION, unknown> {
    let routeIdentity: EndpointRouteIdentity | undefined
    let idempotencyPolicy: EndpointIdempotencyPolicy | undefined
    let appValidationErrorHandler: EndpointValidationErrorHandler | undefined
    let appHandlerWrapper: EndpointHandlerWrapper<EndpointDefinition> | undefined
    let routeRuntime: EndpointRouteRuntime | undefined
    let responseValidation = this.options.validation?.response === true
    const idempotencyOptions = this.idempotencyOptions
    const declaration = this.definition.authorization
    const policies = declaration && declaration !== 'public' ? declaration : undefined

    // `routeIdentity` and `idempotencyPolicy` are injected after `.handler()`
    // returns (via `__set_endpoint_route__`/`__set_endpoint_runtime__`), so
    // the interceptor reads them through getters rather than capturing them
    // by value here.
    const idempotencyWrapper: EndpointHandlerWrapper<DEFINITION> | undefined = idempotencyOptions
      ? createIdempotencyInterceptor<DEFINITION>({
          options: idempotencyOptions,
          getRouteIdentity: () => routeIdentity,
          getPolicy: () => idempotencyPolicy,
          getRouteOptions: () => routeRuntime?.idempotency,
          negotiatesResponseMediaType: this.negotiates,
          authorization: policies,
        })
      : undefined

    const queryArrays = prepareQueryArrays(this.definition.query)
    const handle = async (
      event: RuntimeEvent,
    ): Promise<EndpointHandlerSuccessBody<DEFINITION, unknown>> => {
      const contextResult = await buildContext(
        this.definition,
        event,
        queryArrays,
        idempotencyOptions?.headerName,
        this.offeredMediaTypes,
        this.negotiates,
      )
      if (!contextResult.success) {
        const validationError = resolveValidationErrorResponse(
          contextResult.failure,
          routeRuntime?.onValidationError ?? this.options.onValidationError,
          appValidationErrorHandler,
        )
        if (policies) {
          if (!isErrorStatus(validationError.status))
            throwAuthorizationContractError('Validation errors must have a 4xx or 5xx status.')
          assertSupportedResponseBody(validationError.body)
        }
        return applyValidationErrorResponse(
          event,
          validationError,
          this.negotiates,
        ) as EndpointHandlerSuccessBody<DEFINITION, unknown>
      }

      const context = contextResult.context
      const authorization = policies
        ? await prepareAuthorization(
            policies,
            Object.freeze({ event, request: context.request }),
            this.optionalApprovalStatuses,
          )
        : undefined
      if (authorization) Object.assign(context, authorization.fields)
      const assertHandlerResponse = authorization?.assertHandlerResponse
      const downstreamResponses = assertHandlerResponse
        ? new WeakSet<EndpointRuntimeResponse>()
        : undefined
      // Outermost first: the application wrapper sees every request, then the
      // legacy internal wrapper, with idempotency closest to the handler so a
      // replay still unwinds through every outer layer.
      const wrappers = [
        appHandlerWrapper as EndpointHandlerWrapper<DEFINITION> | undefined,
        this.options.wrapHandler,
        downstreamResponses
          ? async (context: EndpointContext<DEFINITION>, next: EndpointHandlerNext) => {
              const response = idempotencyWrapper
                ? await idempotencyWrapper(context, next)
                : await next()
              downstreamResponses.add(Object.freeze(response))
              return response
            }
          : idempotencyWrapper,
      ].filter((wrapper): wrapper is EndpointHandlerWrapper<DEFINITION> => wrapper !== undefined)

      const execute: EndpointHandlerNext = () =>
        this.executeHandler(handler, context, responseValidation, assertHandlerResponse)
      let response = await wrappers.reduceRight<EndpointHandlerNext>(
        (next, wrapper) => () => wrapper(context, next),
        execute,
      )()
      if (downstreamResponses) {
        const fromDownstream = downstreamResponses.has(response)
        response = {
          status: response.status,
          body: response.body,
          headers: response.headers,
          explicitStatus: response.explicitStatus,
        }
        if (!fromDownstream && !(response.explicitStatus && isErrorStatus(response.status))) {
          throwAuthorizationContractError(
            'A wrapper must return the downstream response or an explicit 4xx or 5xx response.',
          )
        }
        assertSupportedResponseBody(response.body)
      }
      // A wrapper may replace the handler result or skip the handler entirely.
      const stream = this.definition.responses?.[200]
      if (
        isMediaResponseContract(stream) &&
        stream.events &&
        response.status === 200 &&
        !isValidatedStream(response.body, stream)
      ) {
        throw new TypeError('Typed SSE responses require event.stream() for this endpoint')
      }
      return applyEndpointResponse(event, response, this.definition) as EndpointHandlerSuccessBody<
        DEFINITION,
        unknown
      >
    }
    const eventHandler = defineRuntimeHandler(
      policies || idempotencyOptions || this.definition.middlewareResponses
        ? async (event) => {
            try {
              return await handle(event)
            } catch (error) {
              if (
                error instanceof ProviderFailure &&
                this.definition.middlewareResponses?.[error.status] &&
                isErrorStatus(error.status)
              ) {
                assertSupportedResponseBody(error.body)
                const body = JSON.stringify(error.body)
                if (body === undefined) throw new TypeError('Provider failure requires a JSON body')
                return applyEndpointResponse(event, {
                  status: error.status,
                  body,
                  headers: withVaryOnAccept(this.negotiates, {
                    'content-type': 'application/json',
                  }),
                  explicitStatus: true,
                }) as EndpointHandlerSuccessBody<DEFINITION, unknown>
              }
              if ((policies || idempotencyOptions) && isPolicyDenial(error)) {
                return applyEndpointResponse(event, {
                  status: 403,
                  body: { statusCode: 403, statusMessage: 'Forbidden' },
                  headers: withVaryOnAccept(this.negotiates, {
                    'content-type': 'application/json',
                  }),
                  explicitStatus: true,
                }) as EndpointHandlerSuccessBody<DEFINITION, unknown>
              }
              if (policies) return throwAuthorizationFailure(error)
              throw error
            }
          }
        : handle,
    )

    return Object.assign(eventHandler, {
      __endpoint_contract__: this,
      __endpoint_handler_return__: undefined,
      __set_endpoint_route__: (identity: EndpointRouteIdentity) => {
        const normalized = normalizeRouteIdentity(identity)
        if (
          routeIdentity &&
          (routeIdentity.method !== normalized.method ||
            routeIdentity.routeTemplate !== normalized.routeTemplate)
        ) {
          throw new Error(
            `An idempotent endpoint handler cannot be attached to multiple route identities (${routeIdentity.method} ${routeIdentity.routeTemplate} and ${normalized.method} ${normalized.routeTemplate}).`,
          )
        }
        routeIdentity = normalized
      },
      __set_endpoint_runtime__: (
        runtime: EndpointRuntime | undefined,
        endpointRuntime?: EndpointRouteRuntime,
        _identity?: EndpointRouteIdentity,
        attachment?: EndpointRuntimeAttachmentOptions,
      ) => {
        appValidationErrorHandler = runtime?.onValidationError
        appHandlerWrapper = runtime?.wrapHandler
        idempotencyPolicy = runtime?.idempotency
        routeRuntime = endpointRuntime
        if (attachment) {
          responseValidation = attachment.responseValidation
        }
      },
    })
  }

  private async executeHandler(
    handler: (context: EndpointContext<DEFINITION>) => unknown,
    context: EndpointContext<DEFINITION>,
    responseValidation: boolean,
    assertHandlerResponse?: (result: StatusResponse<number, unknown>, status: number) => void,
  ): Promise<EndpointRuntimeResponse> {
    const negotiated = context.responseMediaType as string | undefined
    const result = await handler(context)

    if (isStatusResponse(result)) {
      const { status, body } = result
      if (assertHandlerResponse) {
        assertHandlerResponse(result, status)
        assertSupportedResponseBody(body)
      }
      await this.validateResponse(status, body, responseValidation)
      const headers = this.withResponseHeaders(status, negotiated, result.headers)
      await this.validateResponseHeaders(status, headers, body, responseValidation)
      return { status, body, headers, explicitStatus: true }
    }

    if (assertHandlerResponse)
      throwAuthorizationContractError(
        'An approval policy requires the handler to return a responder result.',
      )
    await this.validateResponse(200, result, responseValidation)
    const headers = this.withResponseHeaders(200, negotiated, undefined)
    await this.validateResponseHeaders(200, headers, result, responseValidation)
    return {
      status: 200,
      body: result,
      headers,
      explicitStatus: false,
    }
  }

  /**
   * Sends the media type this status promises - the negotiated one for a media
   * response, `contentType` for a validated JSON body that is not plain
   * `application/json`. Applied to the response rather than merely documented,
   * which is the difference between a contract and a comment.
   *
   * The handler still wins: a media type it set through `respond()` options,
   * or on a native `Response` it returns, is the more specific answer, and a
   * declaration is only ever the default.
   *
   * `Vary: Accept` is added whenever this endpoint negotiates at all, on every
   * status. It describes the route, not one answer: a cache that saw only the
   * CSV response must still know the JSON one exists.
   */
  private withResponseHeaders(
    status: number,
    negotiated: string | undefined,
    headers: Readonly<Record<string, string>> | undefined,
  ): Readonly<Record<string, string>> | undefined {
    const declared = getDeclaredContentType(this.definition, status, negotiated)
    const hasHandlerContentType =
      headers && Object.keys(headers).some((name) => name.toLowerCase() === 'content-type')
    const contentType =
      declared && !hasHandlerContentType ? { 'content-type': declared } : undefined

    if (!this.negotiates && !contentType) {
      return headers
    }
    return withVaryOnAccept(this.negotiates, { ...contentType, ...headers })
  }

  private async validateResponse(status: number, body: unknown, enabled: boolean) {
    const contract = getResponseContract(this.definition, status)
    if (this.definition.responses && !contract) {
      throw createRuntimeError({
        statusCode: 500,
        statusMessage: 'Response Contract Error',
        data: {
          status,
          issues: [{ message: `Response status ${status} is not declared` }],
        },
      })
    }

    if (
      isMediaResponseContract(contract) &&
      contract.events &&
      !isValidatedStream(body, contract)
    ) {
      throw new TypeError('Typed SSE responses require event.stream()')
    }
    if (!enabled || !contract) {
      return
    }

    // A media response is declared, never checked. There is no schema to
    // check it against, and for a stream, reading it here would consume the
    // very thing the handler is streaming.
    if (isMediaResponseContract(contract)) {
      return
    }

    const schema = getResponseBodySchema(contract)
    const result = await parseValidator(schema, body)
    if (!result.success) {
      throw createRuntimeError({
        statusCode: 500,
        statusMessage: 'Response Contract Error',
        data: {
          status,
          issues: result.issues,
        },
      })
    }
  }

  /** Validate the response headers declared for this status against what will be sent. */
  private async validateResponseHeaders(
    status: number,
    headers: Readonly<Record<string, string>> | undefined,
    body: unknown,
    enabled: boolean,
  ) {
    if (!enabled) {
      return
    }

    const declared = getDeclaredResponseHeaders(this.definition, status)
    if (!declared) {
      return
    }

    const sent = new Map(
      Object.entries(headers ?? {}).map(([name, value]) => [name.toLowerCase(), value]),
    )
    if (body instanceof Response) {
      for (const [name, value] of body.headers) {
        sent.set(name.toLowerCase(), value)
      }
    }
    const issues: ValidationIssue[] = []
    for (const [name, schema] of Object.entries(declared)) {
      const result = await parseValidator(schema, sent.get(name.toLowerCase()))
      if (!result.success) {
        issues.push(
          ...result.issues.map((issue) => ({
            ...issue,
            path: [name, ...(issue.path ?? [])],
          })),
        )
      }
    }

    if (issues.length > 0) {
      throw createRuntimeError({
        statusCode: 500,
        statusMessage: 'Response Contract Error',
        data: {
          status,
          source: 'headers',
          issues,
        },
      })
    }
  }
}

function getDeclaredResponseHeaders(
  definition: EndpointDefinition,
  status: number,
): Record<string, ValidatorSchema> | undefined {
  const contract = getResponseContract(definition, status)
  if (!contract || typeof contract !== 'object' || !('headers' in contract)) {
    return undefined
  }
  const headers = contract.headers
  return headers && Object.keys(headers).length > 0 ? headers : undefined
}

export type EndpointEventHandler<
  DEFINITION extends EndpointDefinition,
  HANDLER_RETURN = unknown,
> = ((event: RuntimeEvent) => Promise<EndpointHandlerSuccessBody<DEFINITION, HANDLER_RETURN>>) & {
  __endpoint_contract__: DefinedEndpoint<DEFINITION>
  __endpoint_handler_return__: HANDLER_RETURN
  __set_endpoint_route__: (identity: EndpointRouteIdentity) => void
  __set_endpoint_runtime__: (
    runtime: EndpointRuntime | undefined,
    endpointRuntime?: EndpointRouteRuntime,
    identity?: EndpointRouteIdentity,
    attachment?: EndpointRuntimeAttachmentOptions,
  ) => void
}

// Exported so endpoint-methods.ts can compute the same success-body type for
// each method member instead of redefining this branching logic.
export type EndpointHandlerSuccessBody<DEFINITION extends EndpointDefinition, HANDLER_RETURN> =
  HasEndpointResponses<DEFINITION> extends true
    ? EndpointSuccessBody<DEFINITION>
    : InferredEndpointHandlerSuccessBody<Awaited<HANDLER_RETURN>>

type InferredEndpointHandlerSuccessBody<VALUE> = UnknownIfNever<
  InferredDirectHandlerSuccessBody<VALUE> | InferredStatusHandlerSuccessBody<VALUE>
>

type InferredDirectHandlerSuccessBody<VALUE> = VALUE extends unknown
  ? VALUE extends StatusResponse<number, unknown>
    ? never
    : VALUE
  : never

type InferredStatusHandlerSuccessBody<VALUE> =
  VALUE extends StatusResponse<infer STATUS extends number, infer BODY>
    ? IsSuccessStatus<STATUS> extends true
      ? BODY
      : never
    : never

/**
 * The assembled definition type for the single-define form.
 *
 * Every `EndpointDefinition` member is reproduced as one generic slot so each
 * one has its own inference site in a single object literal - a shared
 * `DEFINITION` generic cannot work here, because the handler's parameter type
 * would have to be computed from a `DEFINITION` that contains the handler.
 *
 * Slots are declared required-but-possibly-`undefined` rather than optional, so
 * TypeScript can prove the assembled type satisfies `EndpointDefinition`
 * without resolving a conditional-key mapped type. Every downstream mapper
 * already funnels an absent slot and an `undefined` slot to the same place
 * (`InferOutputOrUndefined`, `InferInputOrNever`, `NormalizeResponses`'s
 * `infer ... extends` guards), so the two spellings are equivalent to them.
 *
 * This half deliberately excludes `idempotency`: it is what the idempotency
 * options are constrained against (`EndpointIdempotencyOptions<...>`'s
 * callbacks need `params`/`query`/`body`, never the idempotency metadata), and
 * keeping it idempotency-free is what stops that constraint being circular.
 */
export type AssembledEndpointContract<
  PARAMS extends ValidatorSchema | undefined,
  QUERY extends ValidatorSchema | undefined,
  HEADERS extends ValidatorSchema | undefined,
  BODY extends ValidatorSchema | EndpointBodyMediaTypeMap | undefined,
  RESPONSES extends EndpointResponsesContract | undefined,
  SUMMARY extends string | undefined,
  DESCRIPTION extends string | undefined,
  TAGS extends string[] | undefined,
> = {
  params: PARAMS
  query: QUERY
  headers: HEADERS
  body: BODY
  responses: RESPONSES
  summary: SUMMARY
  description: DESCRIPTION
  tags: TAGS
}

/**
 * The metadata an `idempotency` slot contributes to the assembled definition.
 *
 * `undefined` when no options were given, which is what keeps the slot inert:
 * downstream detection asks `DEFINITION extends { idempotency:
 * EndpointIdempotencyMetadata }`, and `{ idempotency: undefined }` does not
 * match - the same way every other slot already carries `undefined` when
 * absent.
 */
export type IdempotencyMetadataFromOptions<IDEMPOTENCY> = IDEMPOTENCY extends undefined
  ? undefined
  : NormalizeEndpointIdempotencyInput<IDEMPOTENCY>

export type AssembledEndpointDefinition<
  PARAMS extends ValidatorSchema | undefined,
  QUERY extends ValidatorSchema | undefined,
  HEADERS extends ValidatorSchema | undefined,
  BODY extends ValidatorSchema | EndpointBodyMediaTypeMap | undefined,
  RESPONSES extends EndpointResponsesContract | undefined,
  SUMMARY extends string | undefined,
  DESCRIPTION extends string | undefined,
  TAGS extends string[] | undefined,
  IDEMPOTENCY = undefined,
> = AssembledEndpointContract<
  PARAMS,
  QUERY,
  HEADERS,
  BODY,
  RESPONSES,
  SUMMARY,
  DESCRIPTION,
  TAGS
> & { idempotency: IdempotencyMetadataFromOptions<IDEMPOTENCY> }

// The single-define form, declared FIRST so that overload
// resolution picks it - and with it its `const ACTUAL_RETURN` capture - for
// every well-formed merged call. Ordering matters twice over, and in opposite
// directions, which is why these signatures are repeated below:
//
//   - resolution uses the FIRST applicable overload, so the merged signatures
//     must lead or the handler return widens (`{ ok: true }` becomes
//     `{ ok: boolean }` and a `z.literal(true)` response stops matching);
//   - a failed call is elaborated against the LAST applicable overload, so the
//     merged signatures must also trail or every mistake collapses into "No
//     overload matches this call. Type '(...) => ... ' is not assignable to
//     type 'undefined'", attributed to whichever property TypeScript reached
//     first.
//
// The merged form is TWO signatures, one carrying an `idempotency` slot and one
// without, for the same reason `.idempotency()` itself is two overloads: an
// optional slot cannot say whether it was written at all (`idempotency: {}`,
// which is the merged spelling of `.idempotency()` with no arguments, and no
// `idempotency` key at all would assemble the same definition). The options
// also have to be typed as a concrete object rather than as a naked type
// parameter: a naked one leaves the inline `storage`/`scope`/`fingerprint`
// callbacks with no contextual type for their parameter, and TypeScript then
// abandons inference to that parameter entirely and falls back to its default,
// so every such call fails with "not assignable to type 'undefined'". The
// literal `headerName`/`required` are captured by their own type parameters
// instead, which is all the assembled metadata needs.
//
// The idempotent shape leads: a call that writes `idempotency` is rejected by
// the plain shape's excess property check and falls through to this one.
export function defineEndpoint<
  const PARAMS extends ValidatorSchema | undefined = undefined,
  const QUERY extends ValidatorSchema | undefined = undefined,
  const HEADERS extends ValidatorSchema | undefined = undefined,
  const BODY extends ValidatorSchema | EndpointBodyMediaTypeMap | undefined = undefined,
  const RESPONSES extends EndpointResponsesContract | undefined = undefined,
  const SUMMARY extends string | undefined = undefined,
  const DESCRIPTION extends string | undefined = undefined,
  TAGS extends string[] | undefined = undefined,
  const HEADER_NAME extends string = typeof defaultIdempotencyHeaderName,
  const REQUIRED extends boolean = true,
  DEFINITION extends EndpointDefinition = AssembledEndpointDefinition<
    PARAMS,
    QUERY,
    HEADERS,
    BODY,
    RESPONSES,
    SUMMARY,
    DESCRIPTION,
    TAGS,
    { headerName: HEADER_NAME; required: REQUIRED }
  >,
  const ACTUAL_RETURN extends DeepReadonly<HandlerReturn<DEFINITION>> = DeepReadonly<
    HandlerReturn<DEFINITION>
  >,
>(
  definition: Partial<
    AssembledEndpointContract<PARAMS, QUERY, HEADERS, BODY, RESPONSES, SUMMARY, DESCRIPTION, TAGS>
  > & {
    idempotency:
      | true
      | (EndpointIdempotencyOptions<
          AssembledEndpointContract<
            PARAMS,
            QUERY,
            HEADERS,
            BODY,
            RESPONSES,
            SUMMARY,
            DESCRIPTION,
            TAGS
          >
        > & {
          headerName?: HEADER_NAME
          required?: REQUIRED
        })
    handler: CapturedEndpointHandler<DEFINITION, ACTUAL_RETURN>
  },
  options?: EndpointRuntimeOptions,
): EndpointEventHandler<
  DEFINITION,
  HasEndpointResponses<DEFINITION> extends true ? ACTUAL_RETURN : WidenCapturedReturn<ACTUAL_RETURN>
>
export function defineEndpoint<
  const PARAMS extends ValidatorSchema | undefined = undefined,
  const QUERY extends ValidatorSchema | undefined = undefined,
  const HEADERS extends ValidatorSchema | undefined = undefined,
  const BODY extends ValidatorSchema | EndpointBodyMediaTypeMap | undefined = undefined,
  const RESPONSES extends EndpointResponsesContract | undefined = undefined,
  const SUMMARY extends string | undefined = undefined,
  const DESCRIPTION extends string | undefined = undefined,
  TAGS extends string[] | undefined = undefined,
  DEFINITION extends EndpointDefinition = AssembledEndpointDefinition<
    PARAMS,
    QUERY,
    HEADERS,
    BODY,
    RESPONSES,
    SUMMARY,
    DESCRIPTION,
    TAGS,
    undefined
  >,
  const ACTUAL_RETURN extends DeepReadonly<HandlerReturn<DEFINITION>> = DeepReadonly<
    HandlerReturn<DEFINITION>
  >,
>(
  definition: Partial<
    AssembledEndpointContract<PARAMS, QUERY, HEADERS, BODY, RESPONSES, SUMMARY, DESCRIPTION, TAGS>
  > & {
    handler: CapturedEndpointHandler<DEFINITION, ACTUAL_RETURN>
  },
  options?: EndpointRuntimeOptions,
): EndpointEventHandler<
  DEFINITION,
  HasEndpointResponses<DEFINITION> extends true ? ACTUAL_RETURN : WidenCapturedReturn<ACTUAL_RETURN>
>
// The two-call form. Note that `& { handler?: never }` on
// the type parameter's constraint is load-bearing. Without it, a merged call
// whose handler return does not match its contract quietly falls through to
// this overload and resolves to a plain `DefinedEndpoint` - no error at all at
// the call site. It has to sit on the *constraint* rather than on the parameter
// type: `DEFINITION & { handler?: never }` as a parameter type stops DEFINITION
// being a naked type parameter, inference to it is skipped, and every property
// is then reported as "not assignable to type 'never'".
export function defineEndpoint<const DEFINITION extends EndpointDefinition & { handler?: never }>(
  definition: DEFINITION &
    ([DEFINITION] extends [{ idempotency: unknown }] ? { idempotency?: never } : unknown),
  options?: EndpointRuntimeOptions,
): DefinedEndpoint<DEFINITION>
// The merged signatures again, verbatim and in the same order. See
// the ordering note on the first copies - these trailing duplicates exist only
// so TypeScript elaborates a failed merged call against a merged signature
// instead of against the contract-only one.
//
// Two conditions keep that working, and `test/overload-duplication.test.ts`
// pins both, because breaking either degrades an error message rather than
// failing a type check:
//
//   - a trailing copy must stay byte-identical to its leading one;
//   - every overload must keep the same arity. The elaboration picks the last
//     candidate that PASSED the arity check, not the last declaration, so a
//     copy taking a different number of parameters is filtered out first and
//     silently stops owning the error.
//
// The plain shape stays LAST of all,
// which is what keeps a hand-written `idempotency` attributed to that property
// ("does not exist in type") rather than to a member inside it; a real mistake
// elsewhere in an idempotent merged call is still reported on its own terms.
export function defineEndpoint<
  const PARAMS extends ValidatorSchema | undefined = undefined,
  const QUERY extends ValidatorSchema | undefined = undefined,
  const HEADERS extends ValidatorSchema | undefined = undefined,
  const BODY extends ValidatorSchema | EndpointBodyMediaTypeMap | undefined = undefined,
  const RESPONSES extends EndpointResponsesContract | undefined = undefined,
  const SUMMARY extends string | undefined = undefined,
  const DESCRIPTION extends string | undefined = undefined,
  TAGS extends string[] | undefined = undefined,
  const HEADER_NAME extends string = typeof defaultIdempotencyHeaderName,
  const REQUIRED extends boolean = true,
  DEFINITION extends EndpointDefinition = AssembledEndpointDefinition<
    PARAMS,
    QUERY,
    HEADERS,
    BODY,
    RESPONSES,
    SUMMARY,
    DESCRIPTION,
    TAGS,
    { headerName: HEADER_NAME; required: REQUIRED }
  >,
  const ACTUAL_RETURN extends DeepReadonly<HandlerReturn<DEFINITION>> = DeepReadonly<
    HandlerReturn<DEFINITION>
  >,
>(
  definition: Partial<
    AssembledEndpointContract<PARAMS, QUERY, HEADERS, BODY, RESPONSES, SUMMARY, DESCRIPTION, TAGS>
  > & {
    idempotency:
      | true
      | (EndpointIdempotencyOptions<
          AssembledEndpointContract<
            PARAMS,
            QUERY,
            HEADERS,
            BODY,
            RESPONSES,
            SUMMARY,
            DESCRIPTION,
            TAGS
          >
        > & {
          headerName?: HEADER_NAME
          required?: REQUIRED
        })
    handler: CapturedEndpointHandler<DEFINITION, ACTUAL_RETURN>
  },
  options?: EndpointRuntimeOptions,
): EndpointEventHandler<
  DEFINITION,
  HasEndpointResponses<DEFINITION> extends true ? ACTUAL_RETURN : WidenCapturedReturn<ACTUAL_RETURN>
>
export function defineEndpoint<
  const PARAMS extends ValidatorSchema | undefined = undefined,
  const QUERY extends ValidatorSchema | undefined = undefined,
  const HEADERS extends ValidatorSchema | undefined = undefined,
  const BODY extends ValidatorSchema | EndpointBodyMediaTypeMap | undefined = undefined,
  const RESPONSES extends EndpointResponsesContract | undefined = undefined,
  const SUMMARY extends string | undefined = undefined,
  const DESCRIPTION extends string | undefined = undefined,
  TAGS extends string[] | undefined = undefined,
  DEFINITION extends EndpointDefinition = AssembledEndpointDefinition<
    PARAMS,
    QUERY,
    HEADERS,
    BODY,
    RESPONSES,
    SUMMARY,
    DESCRIPTION,
    TAGS,
    undefined
  >,
  const ACTUAL_RETURN extends DeepReadonly<HandlerReturn<DEFINITION>> = DeepReadonly<
    HandlerReturn<DEFINITION>
  >,
>(
  definition: Partial<
    AssembledEndpointContract<PARAMS, QUERY, HEADERS, BODY, RESPONSES, SUMMARY, DESCRIPTION, TAGS>
  > & {
    handler: CapturedEndpointHandler<DEFINITION, ACTUAL_RETURN>
  },
  options?: EndpointRuntimeOptions,
): EndpointEventHandler<
  DEFINITION,
  HasEndpointResponses<DEFINITION> extends true ? ACTUAL_RETURN : WidenCapturedReturn<ACTUAL_RETURN>
>
export function defineEndpoint(
  definition: Omit<EndpointDefinition, 'idempotency'> & {
    handler?: (context: never) => unknown
    // The merged form's slot carries idempotency *options*; the metadata is
    // produced by `.idempotency()` below, never written by a caller.
    idempotency?: true | EndpointIdempotencyOptions<EndpointDefinition>
  },
  options?: EndpointRuntimeOptions,
): unknown {
  // A media-type-map `body` is validated here so a malformed map fails at
  // definition time — including the jiti evaluation Nuxt performs at build
  // time — rather than surfacing as a confusing runtime error on first
  // request. A single schema `body` needs no extra validation here: its
  // shape is checked the same way it always was, by `parseValidator` at
  // request time. This is delegated to a non-generic helper (rather than
  // narrowing `definition.body` inline) so control-flow narrowing on a
  // generic parameter's property can't leak into `DEFINITION` inference for
  // the `return` below.
  const { handler, idempotency, authorization, ...metadata } = definition
  const contract = { ...metadata, authorization: normalizeEndpointAuthorization(authorization) }
  validateEndpointDefinition(contract)
  const base = new DefinedEndpoint(contract, options)
  // Routing the merged form's `idempotency` slot through the builder method is
  // deliberate: `.idempotency()` already normalizes the options, asserts the
  // fingerprint is determinable, and creates the runtime marker - in that order
  // and before any handler is attached.
  const endpoint =
    idempotency === undefined
      ? base
      : idempotency === true
        ? base.idempotency()
        : base.idempotency(idempotency as never)
  // The merged form hands back the event handler, which carries the
  // same `__endpoint_contract__` marker discovery already reads off a route
  // module's default export.
  return handler === undefined ? endpoint : endpoint.handler(handler as never)
}

// Shared only with the H3-compatible route-handler adapter. It deliberately
// stays out of runtime/index.ts so it does not become application API.
export function validateEndpointDefinition(contract: EndpointDefinition): void {
  validateEndpointName(contract.name)
  validateEndpointIdempotencyDefinition(contract.idempotency)
  validateEndpointBodyDefinition(contract.body)
  validateEndpointResponseDefinitions(contract)
  streamMetadata(contract)
}

function validateEndpointName(name: EndpointDefinition['name']): void {
  if (name === undefined) return
  if (typeof name !== 'string' || !isValidEndpointName(name)) {
    throw new TypeError(
      `Endpoint name must be a valid JavaScript identifier. Received ${JSON.stringify(name)}.`,
    )
  }
  if (isReservedEndpointName(name)) {
    throw new TypeError(`Endpoint name \`${name}\` is reserved by $endpoint.`)
  }
}

function validateEndpointIdempotencyDefinition(
  idempotency: EndpointDefinition['idempotency'],
): void {
  if (idempotency === undefined) return
  if (typeof idempotency !== 'object' || idempotency === null) {
    throw new TypeError('Endpoint idempotency metadata must be normalized before execution.')
  }

  for (const runtimeOption of idempotencyRouteContractForbiddenOptionKeys) {
    if (runtimeOption in idempotency) {
      throw new TypeError(
        `Runtime-only idempotency option \`${runtimeOption}\` cannot be declared in a route contract. Use idempotency: true, or an object containing only headerName and required.`,
      )
    }
  }
  if (
    idempotency.enabled !== true ||
    typeof idempotency.headerName !== 'string' ||
    !isValidHttpHeaderName(idempotency.headerName) ||
    typeof idempotency.required !== 'boolean'
  ) {
    throw new TypeError('Endpoint idempotency metadata is invalid.')
  }
}

function validateEndpointBodyDefinition(body: EndpointDefinition['body']): void {
  if (body !== undefined && isBodyMediaTypeMap(body)) {
    validateBodyMediaTypeMapDefinition(body)
  }
}

// Checked at definition time, which is also build time. TypeScript already
// rejects the removed singular `response` slot for TS authors (excess
// property), but discovery jiti-evaluates plain JS route modules too, so the
// removal is also enforced here with a migration hint.
function validateEndpointResponseDefinitions(contract: EndpointDefinition): void {
  if ('response' in contract) {
    throw new TypeError(
      'The `response` contract was removed; declare `responses: { 200: … }` instead.',
    )
  }
  const declared: [string, ResponseContract][] = contract.responses
    ? Object.entries(contract.responses)
    : []

  for (const [status, contract] of declared) {
    if (isMediaResponseContract(contract)) {
      if ('body' in contract) {
        throw new TypeError(
          `Response ${status} declares both media and body. A media response is never validated - describe it with schema instead, which documents it without claiming it is checked.`,
        )
      }
      const mediaTypes = mediaTypesOf(contract)
      validateMediaTypeDeclarations(status, mediaTypes)
      validateMediaSchemaDeclaration(status, mediaTypes, contract.schema)
      continue
    }

    const contentType = getValidatedContentType(contract)
    if (contentType === undefined) {
      continue
    }
    if (typeof contentType !== 'string') {
      throw new TypeError(`Response ${status} declares a contentType that is not a string.`)
    }
    // A validated body is serialized as JSON, so a non-JSON media type here
    // would describe one thing and send another. `media` is the door for that,
    // and it is named in the message rather than left to be discovered.
    if (!isJsonMediaType(contentType)) {
      throw new TypeError(
        `Response ${status} declares contentType '${contentType}' on a validated body, which is always sent as JSON. Declare media: '${contentType}' instead - it sends what the handler returns and documents that media type.`,
      )
    }
  }
}

/**
 * Checks declared media types the way the request side checks its media-type
 * map keys. Without this, `media: ['csv', 'json']` or the comma-joined
 * `media: 'text/csv, application/json'` reach the runtime intact and turn into
 * a permanent 406 or a nonsense `Content-Type` - a typo becoming a silent
 * outage rather than a build error.
 */
function validateMediaTypeDeclarations(status: string, mediaTypes: readonly string[]): void {
  if (mediaTypes.length === 0) {
    throw new TypeError(`Response ${status} declares an empty list of media types.`)
  }

  const seen = new Set<string>()
  for (const mediaType of mediaTypes) {
    if (typeof mediaType !== 'string' || mediaType.trim() === '') {
      throw new TypeError(`Response ${status} declares an empty media type.`)
    }
    if (mediaType !== mediaType.trim() || mediaType !== mediaType.toLowerCase()) {
      throw new TypeError(
        `Response ${status} declares media type "${mediaType}", which must be lowercase and free of surrounding whitespace.`,
      )
    }
    if (!/^[\w.+-]+\/[\w.+-]+$/.test(mediaType)) {
      throw new TypeError(
        `Response ${status} declares "${mediaType}", which is not a single type/subtype media type. Declare each one as its own array entry.`,
      )
    }
    if (seen.has(mediaType)) {
      throw new TypeError(`Response ${status} declares media type "${mediaType}" more than once.`)
    }
    seen.add(mediaType)
  }
}

/**
 * One schema cannot honestly describe two representations, so a bare schema is
 * only accepted for a response that declares one media type. With several, the
 * author names which one each schema documents - and naming a type the response
 * does not declare is a typo worth failing on rather than silently ignoring.
 */
function validateMediaSchemaDeclaration(
  status: string,
  mediaTypes: readonly string[],
  schema: MediaResponseContract['schema'],
): void {
  if (schema === undefined) {
    return
  }
  if (!isMediaSchemaMap(schema)) {
    if (mediaTypes.length > 1) {
      throw new TypeError(
        `Response ${status} declares one schema for ${mediaTypes.length} media types. One schema cannot describe them all - key it by media type instead, for example { '${mediaTypes[0]}': schema }.`,
      )
    }
    return
  }

  for (const mediaType of Object.keys(schema)) {
    if (!mediaTypes.includes(mediaType)) {
      throw new TypeError(
        `Response ${status} declares a schema for media type "${mediaType}", which it does not declare in media.`,
      )
    }
  }
}

function getValidatedContentType(contract: ResponseContract): unknown {
  return typeof contract === 'object' && contract !== null && 'contentType' in contract
    ? contract.contentType
    : undefined
}

// One signature, deliberately not overloaded: any preceding overload defeats
// the `const` capture of ACTUAL_RETURN, and the capture is what keeps inline
// literals and tuples narrow without `as const`. The readonly projection in
// the constraint accepts the captured value against the contract, tuple arity
// included.
//
// Endpoints without declared responses need the opposite treatment - their
// client type comes from the handler return, where a sample `name: 'Tom'`
// must widen to `string`. That reversal happens in the return type, which is
// safe: a conditional there does not reach the parameter being captured.
export function defineEndpointHandler<
  const DEFINITION extends EndpointDefinition,
  const ACTUAL_RETURN extends DeepReadonly<HandlerReturn<DEFINITION>> = DeepReadonly<
    HandlerReturn<DEFINITION>
  >,
>(
  endpoint: DefinedEndpoint<DEFINITION>,
  handler: CapturedEndpointHandler<DEFINITION, ACTUAL_RETURN>,
): EndpointEventHandler<
  DEFINITION,
  HasEndpointResponses<DEFINITION> extends true ? ACTUAL_RETURN : WidenCapturedReturn<ACTUAL_RETURN>
>
export function defineEndpointHandler<const DEFINITION extends EndpointDefinition>(
  endpoint: DefinedEndpoint<DEFINITION>,
  handler: (context: EndpointContext<DEFINITION>) => unknown,
): EndpointEventHandler<DEFINITION, unknown> {
  return endpoint.handler(handler as never)
}

async function buildContext<DEFINITION extends EndpointDefinition>(
  definition: DEFINITION,
  event: RuntimeEvent,
  queryArrays: ReturnType<typeof prepareQueryArrays>,
  excludedHeaderName?: string,
  offeredMediaTypes: readonly string[] = [],
  negotiates = false,
): Promise<BuildContextResult<DEFINITION>> {
  // Negotiated first, and refused first. `Accept` does not depend on anything
  // else in the request, and a request that accepts nothing this endpoint can
  // produce is not worth reading a body for - the mirror 415 is decided before
  // the body is read for the same reason.
  let responseMediaType: string | undefined
  if (negotiates) {
    const accept = getRuntimeRequestHeaders(event).accept ?? null
    responseMediaType = negotiateMediaType(accept, offeredMediaTypes)
    if (responseMediaType === undefined) {
      return {
        success: false,
        failure: {
          kind: 'accept',
          source: 'headers',
          received: accept,
          supportedMediaTypes: offeredMediaTypes,
          event,
        },
      }
    }
  } else {
    // A single declared representation still reaches the handler here, so the
    // field means the same thing whether or not the endpoint negotiates: what
    // this response is being sent as.
    responseMediaType = offeredMediaTypes[0]
  }

  const params = await parsePart(definition.params, getRuntimeParams(event))
  if (!params.success) return validationFailure(event, 'params', params.issues)

  const query = await parsePart(
    definition.query,
    normalizeQueryArrays(getRuntimeQuery(event), queryArrays),
  )
  if (!query.success) return validationFailure(event, 'query', query.issues)

  const headers = await parsePart(
    definition.headers,
    omitRequestHeader(getRuntimeRequestHeaders(event), excludedHeaderName),
  )
  if (!headers.success) return validationFailure(event, 'headers', headers.issues)

  let body: ParsedRequestPart
  let bodyMediaType: string | undefined
  if (!definition.body) {
    // No `body` contract: identical to the pre-media-type-map behavior.
    body = { success: true, value: undefined }
    bodyMediaType = undefined
  } else if (!isBodyMediaTypeMap(definition.body)) {
    // Single-schema `body` contract: the original code path, untouched.
    body = await parsePart(definition.body, await readRuntimeBody(event))
    bodyMediaType = undefined
  } else {
    const resolution = await resolveBodyMediaTypeMember(event, definition.body)
    if (!resolution.success) {
      return { success: false, failure: resolution.failure }
    }
    const member = definition.body[resolution.mediaType]
    // An unparsed member has nothing to check: the bytes are the value.
    body =
      member === true
        ? { success: true, value: resolution.raw }
        : await parsePart(member, resolution.raw)
    bodyMediaType = resolution.mediaType
  }
  if (!body.success) return validationFailure(event, 'body', body.issues)

  return {
    success: true,
    context: {
      event,
      request: getRuntimeWebRequest(event),
      params: params.value,
      query: query.value,
      headers: headers.value,
      body: body.value,
      bodyMediaType,
      responseMediaType,
      respond: createResponse,
    } as EndpointContext<DEFINITION>,
  }
}

type BodyMediaTypeResolution =
  | { success: true; mediaType: string; raw: unknown }
  | { success: false; failure: EndpointValidationFailure }

// Selects the media-type map member matching the request's Content-Type and
// reads the body with the parser that member's media type requires. Never
// runs for a single-schema `body` contract.
async function resolveBodyMediaTypeMember(
  event: RuntimeEvent,
  map: EndpointBodyMediaTypeMap,
): Promise<BodyMediaTypeResolution> {
  const contentType = normalizeBodyContentType(getRuntimeRequestHeaders(event)['content-type'])
  const supportedMediaTypes = Object.keys(map)

  if (contentType === undefined || !(contentType in map)) {
    return {
      success: false,
      failure: {
        kind: 'media-type',
        source: 'body',
        received: contentType ?? null,
        supportedMediaTypes,
        event,
      },
    }
  }

  return {
    success: true,
    mediaType: contentType,
    raw: await readBodyForMediaType(event, contentType, map[contentType] === true),
  }
}

async function readBodyForMediaType(
  event: RuntimeEvent,
  mediaType: string,
  unparsed: boolean,
): Promise<unknown> {
  // Bytes, not a stream: the value lands in `context.body`, which the
  // idempotency fingerprint projects and `JSON.stringify` would flatten a
  // stream to `{}`. Streaming a request body is the raw-event escape hatch.
  if (unparsed) {
    return readRuntimeBinaryBody(event)
  }
  if (mediaType === 'multipart/form-data') {
    return formDataToPlainObject(await readRuntimeFormData(event))
  }
  if (mediaType.startsWith('text/')) {
    return readRuntimeTextBody(event)
  }
  // 'application/json' and 'application/x-www-form-urlencoded': h3's
  // readBody natively supports both.
  return readRuntimeBody(event)
}

function validationFailure(
  event: RuntimeEvent,
  source: EndpointValidationSource,
  issues: readonly ValidationIssue[],
): RequestValidationFailure {
  return { success: false, failure: { kind: 'schema', source, issues, event } }
}

// The default shape, used when no handler claims the failure. It is built here
// rather than in `buildContext` so a handler can replace it before anything is
// written to the event.
function defaultValidationErrorResponse(
  failure: EndpointValidationFailure,
): EndpointValidationErrorResponse {
  if (failure.kind === 'accept') {
    return {
      status: 406,
      statusText: 'Not Acceptable',
      body: {
        statusCode: 406,
        statusMessage: 'Not Acceptable',
        data: {
          message: 'This endpoint cannot produce any media type the request accepts.',
          received: failure.received,
          supportedMediaTypes: [...failure.supportedMediaTypes],
        },
      },
      headers: { 'content-type': 'application/json' },
    }
  }

  if (failure.kind === 'media-type') {
    return {
      status: 415,
      statusText: 'Unsupported Media Type',
      body: {
        statusCode: 415,
        statusMessage: 'Unsupported Media Type',
        data: {
          message: 'The request Content-Type does not match this endpoint body contract.',
          received: failure.received,
          supportedMediaTypes: [...failure.supportedMediaTypes],
        },
      },
      headers: { 'content-type': 'application/json' },
    }
  }

  return {
    status: 400,
    statusText: 'Validation Error',
    body: {
      statusCode: 400,
      statusMessage: 'Validation Error',
      data: { [failure.source]: failure.issues.map(toRequestValidationIssue) },
    },
    headers: { 'content-type': 'application/json' },
  }
}

// Route/legacy handler wins, then the application-wide one, then the default.
function resolveValidationErrorResponse(
  failure: EndpointValidationFailure,
  endpointHandler: EndpointValidationErrorHandler | undefined,
  appHandler: EndpointValidationErrorHandler | undefined,
): EndpointValidationErrorResponse {
  for (const handler of [endpointHandler, appHandler]) {
    if (!handler) continue
    const result = handler(failure)
    if (isValidationErrorResponse(result)) {
      return result
    }
  }
  return defaultValidationErrorResponse(failure)
}

function applyValidationErrorResponse(
  event: RuntimeEvent,
  response: EndpointValidationErrorResponse,
  negotiates: boolean,
): unknown {
  setRuntimeResponseStatus(event, response.status, response.statusText)
  setRuntimeResponseHeaders(
    event,
    // A refusal varies by `Accept` as much as an answer does - the 406 most of
    // all, since it is the response a cache must never reuse for a client that
    // accepts something else.
    withVaryOnAccept(negotiates, { 'content-type': 'application/json', ...response.headers }),
  )
  return response.body
}

/**
 * Adds `Accept` to `Vary` rather than replacing it. `Vary` lists the request
 * fields an answer depends on, so a handler that declared its own
 * (`Accept-Encoding`, say) is stating something additional, not something
 * competing - letting either side win would drop a real dependency and hand
 * caches a wrong answer. Case is normalized so a handler's `Vary` and this one
 * cannot end up as two separate header entries.
 */
function withVaryOnAccept(
  negotiates: boolean,
  headers: Record<string, string>,
): Record<string, string> {
  if (!negotiates) {
    return headers
  }

  const merged: Record<string, string> = {}
  const declared: string[] = []
  for (const [name, value] of Object.entries(headers)) {
    if (name.toLowerCase() === 'vary') {
      declared.push(value)
      continue
    }
    merged[name] = value
  }

  const fields = ['Accept']
  for (const field of declared.join(',').split(',')) {
    const trimmed = field.trim()
    if (trimmed !== '' && !fields.some((known) => known.toLowerCase() === trimmed.toLowerCase())) {
      fields.push(trimmed)
    }
  }
  merged.vary = fields.join(', ')
  return merged
}

function toRequestValidationIssue(issue: ValidationIssue): RequestValidationIssue {
  const runtimeIssue = issue as ValidationIssue & { type?: unknown }
  const path = issue.path
    ?.map((segment) => {
      if (typeof segment === 'string' || typeof segment === 'number') return segment
      if (typeof segment === 'object' && segment !== null && 'key' in segment) {
        return typeof segment.key === 'string' || typeof segment.key === 'number'
          ? segment.key
          : undefined
      }
      return undefined
    })
    .filter((segment): segment is string | number => segment !== undefined)
  const code = issue.code ?? (typeof runtimeIssue.type === 'string' ? runtimeIssue.type : undefined)

  return {
    ...(path?.length ? { path } : {}),
    message: issue.message,
    ...(code ? { code } : {}),
  }
}

function createIdempotencyRuntimeMarker(
  predicate: (key: IdempotencyRuntimeOptionKey) => boolean,
): EndpointIdempotencyRuntimeMarker {
  return Object.fromEntries(
    idempotencyRuntimeOptionKeys.map((key) => [key, predicate(key)]),
  ) as EndpointIdempotencyRuntimeMarker
}

/**
 * The default fingerprint projects validated `params`, `query`, and `body`. With
 * no `body` contract there is no validated body to project, and whether the
 * handler reads one itself is not something we can see - so the two cases we
 * would need to tell apart are indistinguishable from here:
 *
 * - a genuinely payload-free operation, where the key alone identifies it, and
 * - a handler reading an undeclared body, where the default fingerprint would
 *   match two different payloads and replay the first response to the second.
 *
 * The second silently completes a write with the wrong answer, so rather than
 * guess, the author states what identifies the request.
 */
function assertIdempotencyFingerprintIsDeterminable(
  definition: EndpointDefinition,
  options: { fingerprint?: unknown } | undefined,
): void {
  if (definition.body !== undefined || options?.fingerprint !== undefined) {
    return
  }
  throw new TypeError(
    'An idempotent endpoint that declares no body contract needs an explicit fingerprint, because the default one cannot see a body the handler reads itself. Add `fingerprint: ({ params }) => ({ params })`, or `fingerprint: () => ({})` if the operation genuinely takes no input.',
  )
}

function normalizeIdempotencyOptions<DEFINITION extends EndpointDefinition>(
  options: EndpointIdempotencyOptions<DEFINITION>,
): NormalizedEndpointIdempotencyOptions {
  if (typeof options !== 'object' || options === null || Array.isArray(options)) {
    throw new TypeError('Idempotency options must be an object')
  }
  if (options.enabled !== undefined && options.enabled !== true) {
    throw new TypeError('idempotency.enabled can only be true; omit idempotency to disable it.')
  }
  const unknown = Object.keys(options).find(
    (key) =>
      ![
        'enabled',
        'storage',
        'scope',
        'authorization',
        'fingerprint',
        'headerName',
        'required',
        'leaseTtlMs',
        'replayTtlMs',
        'replayStatuses',
      ].includes(key),
  )
  if (unknown) {
    throw new TypeError(`Unknown idempotency option \`${unknown}\``)
  }
  if (options.storage !== undefined && typeof options.storage !== 'function') {
    throw new TypeError('Idempotency storage must be a function')
  }
  if (
    options.scope !== undefined &&
    options.scope !== 'global' &&
    typeof options.scope !== 'function'
  ) {
    throw new TypeError('Idempotency scope must be "global" or a function')
  }
  if (
    options.authorization !== undefined &&
    options.authorization !== 'public' &&
    options.authorization !== 'middleware' &&
    typeof options.authorization !== 'function'
  ) {
    throw new TypeError('Idempotency authorization must be "public", "middleware", or a function')
  }
  if (options.fingerprint !== undefined && typeof options.fingerprint !== 'function') {
    throw new TypeError('Idempotency fingerprint must be a function')
  }
  if (options.headerName !== undefined && typeof options.headerName !== 'string') {
    throw new TypeError('Idempotency headerName must be a string')
  }
  if (options.required !== undefined && typeof options.required !== 'boolean') {
    throw new TypeError('Idempotency required must be a boolean')
  }
  if (options.replayStatuses !== undefined && !Array.isArray(options.replayStatuses)) {
    throw new TypeError('Idempotency replayStatuses must be an array')
  }
  const headerName = options.headerName ?? defaultIdempotencyHeaderName
  if (!isValidHttpHeaderName(headerName)) {
    throw new TypeError('Idempotency headerName must be a valid HTTP header field name')
  }

  const replayStatuses = options.replayStatuses ?? []
  for (const status of replayStatuses) {
    if (!Number.isInteger(status) || status < 100 || status > 599) {
      throw new TypeError('Idempotency replayStatuses must contain HTTP status integers')
    }
  }

  // The endpoint-validated context types (`EndpointIdempotencyContext<DEFINITION>`)
  // are erased to the runtime's untyped context at this boundary; the actual
  // object handed to these callbacks at request time is identical either way.
  const runtimeCallbacks = options as unknown as Pick<
    NormalizedEndpointIdempotencyOptions,
    'storage' | 'scope' | 'authorization' | 'fingerprint'
  >

  return {
    storage: runtimeCallbacks.storage,
    scope: runtimeCallbacks.scope,
    authorization: runtimeCallbacks.authorization,
    fingerprint: runtimeCallbacks.fingerprint,
    headerName,
    required: options.required ?? true,
    leaseTtlMs:
      options.leaseTtlMs !== undefined
        ? validateIdempotencyTtl(options.leaseTtlMs, 'leaseTtlMs')
        : undefined,
    replayTtlMs:
      options.replayTtlMs !== undefined
        ? validateIdempotencyTtl(options.replayTtlMs, 'replayTtlMs')
        : undefined,
    replayStatuses: [...replayStatuses],
  }
}

function omitRequestHeader(
  headers: Readonly<Record<string, unknown>>,
  excludedHeaderName?: string,
): Record<string, unknown> {
  if (!excludedHeaderName) {
    return { ...headers }
  }
  const lowerName = excludedHeaderName.toLowerCase()
  return Object.fromEntries(
    Object.entries(headers).filter(([name]) => name.toLowerCase() !== lowerName),
  )
}

// Exported so endpoint-methods.ts's dispatcher can normalize the identity it
// forwards to each sub-handler the same way a single-method route does.
export function normalizeRouteIdentity(identity: EndpointRouteIdentity): EndpointRouteIdentity {
  if (!identity.method || !identity.routeTemplate) {
    throw new TypeError('Endpoint route identity requires a method and routeTemplate')
  }
  return { method: identity.method.toLowerCase(), routeTemplate: identity.routeTemplate }
}

function applyEndpointResponse(
  event: RuntimeEvent,
  response: EndpointRuntimeResponse,
  definition?: EndpointDefinition,
): unknown {
  if (response.explicitStatus) {
    setRuntimeResponseStatus(event, response.status)
  }
  if (response.headers) {
    setRuntimeResponseHeaders(event, { ...response.headers })
  }
  const { body } = response
  // H3 sends bare strings as text. Only encode declared JSON strings, after
  // respond() headers have taken precedence over headers set on the event.
  if (typeof body === 'string' && definition && response.status !== 204) {
    const contract = getResponseContract(definition, response.status)
    if (contract && !isMediaResponseContract(contract)) {
      const type = getRuntimeResponseHeader(event, 'content-type')
      if (type && !isJsonMediaType(type)) return body
      const json = JSON.stringify(body)
      if (!type) setRuntimeResponseHeaders(event, { 'content-type': 'application/json' })
      if (getRuntimeResponseHeader(event, 'content-length') !== undefined)
        setRuntimeResponseHeaders(event, {
          'content-length': String(new TextEncoder().encode(json).byteLength),
        })
      return json
    }
  }
  if (!response.explicitStatus || response.status !== 204) return body

  const stream = body instanceof Response ? body.body : body
  if (stream instanceof ReadableStream) {
    // A tee branch can wait for its sibling to finish before cancellation settles.
    void stream.cancel().catch(() => {})
  } else if (
    stream &&
    typeof stream === 'object' &&
    'pipe' in stream &&
    typeof stream.pipe === 'function' &&
    'destroy' in stream &&
    typeof stream.destroy === 'function'
  ) {
    stream.destroy()
  }

  if (!(body instanceof Response)) return null
  // Let H3 apply the native headers over the declared defaults, preserving cookies.
  return body.status === 204 ? body : new Response(null, { status: 204, headers: body.headers })
}

// The media type this status promises, or `undefined` when it is plain
// `application/json` and the HTTP layer's own default already says so.
//
// For a media response the negotiated type wins, but only when this status
// actually offers it: a route can negotiate `text/csv` for its 200 and still
// answer 404 with a JSON problem document, and that answer must not be
// mislabelled as CSV.
function getDeclaredContentType(
  definition: EndpointDefinition,
  status: number,
  negotiated: string | undefined,
): string | undefined {
  const contract = getResponseContract(definition, status)
  if (!contract) {
    return undefined
  }
  if (isMediaResponseContract(contract)) {
    const offered = mediaTypesOf(contract)
    return negotiated && offered.includes(negotiated) ? negotiated : offered[0]
  }
  const contentType = getValidatedContentType(contract)
  return typeof contentType === 'string' ? contentType : undefined
}

/**
 * Every media type the endpoint can produce, across all of its statuses, in
 * declaration order and de-duplicated. This is what `Accept` is negotiated
 * against, and its order is the endpoint's own preference.
 */
function offeredResponseMediaTypes(definition: EndpointDefinition): readonly string[] {
  const responses = definition.responses
  if (!responses) {
    return []
  }

  const offered: string[] = []
  for (const [status, contract] of Object.entries(responses)) {
    // Success statuses only, matching `ResponseMediaTypes`: a media-typed
    // error is not an alternative the caller picks between, and offering one
    // would let a request negotiate its way into a 406.
    if (!isSuccessStatusKey(status) || !isMediaResponseContract(contract)) {
      continue
    }
    for (const mediaType of mediaTypesOf(contract)) {
      if (!offered.includes(mediaType)) {
        offered.push(mediaType)
      }
    }
  }
  return offered
}

function isSuccessStatusKey(status: string): boolean {
  const parsed = Number(status)
  return Number.isInteger(parsed) && parsed >= 200 && parsed < 300
}

function getResponseContract(
  definition: EndpointDefinition,
  status: number,
): ResponseContract | undefined {
  if (definition.responses) {
    return definition.responses[status] || definition.responses[String(status)]
  }
  return undefined
}

function getResponseBodySchema(contract: Exclude<ResponseContract, MediaResponseContract>) {
  if (typeof contract === 'object' && contract !== null && 'body' in contract) {
    return contract.body
  }
  return contract
}

async function parsePart(
  schema: ValidatorSchema | undefined,
  input: unknown,
): Promise<ParsedRequestPart> {
  if (!schema) {
    return { success: true, value: undefined }
  }

  const result = await parseValidator(schema, input)
  if (result.success) {
    return { success: true, value: result.value }
  }

  return { success: false, issues: result.issues }
}
