import { streamSignal, terminateFailedStream } from './platform'
import { streamResponder, type StreamResponder } from './sse-server'
import { isMediaResponseContract } from './response'
import type { MergeResponseMaps } from './server-route-config'
import {
  assertCompatibleProviderResponses,
  mergeProviderResponses,
  prepareProviders,
  type ProviderResponses,
  type ProvidedContext,
  type ContextProviders,
} from './endpoint-middleware'
import { normalizeEndpointAuthorization } from './authorization'
import type {
  AuthorizationDeclarationConstraint,
  ResponseApprovalConstraint,
  EndpointAuthorization,
  EndpointAuthorizationFields,
  EndpointRouteResponder,
  EndpointRouteHandlerReturn as HandlerReturn,
} from './authorization'
import type {
  DeepReadonly,
  EndpointBodyMediaTypeMap,
  EndpointContext,
  EndpointDefinition,
  EndpointIdempotencyInput,
  EndpointResponsesContract,
  HasEndpointResponses,
  NormalizeEndpointIdempotencyInput,
  WidenCapturedReturn,
} from './contract'
import type { EndpointFormContract } from './contract'
import type { NativeFormProjectionConstraint } from './form-projection'
import type { IdempotencyRouteContractForbiddenOptionKey } from './idempotency'
import {
  applyCursorPaginationContract,
  type ApplyPaginationQuery,
  type ApplyPaginationResponses,
  type CursorPaginationPage,
  type EndpointCursorPaginationContract,
  type EndpointPaginationContract,
  type PaginationContractConstraint,
} from './pagination'
import type { StatusResponse } from './response'
import {
  defineEndpointHandler,
  type AssembledEndpointContract,
  DefinedEndpoint,
  type EndpointHandlerSuccessBody,
  type EndpointRuntimeOptions,
  validateEndpointDefinition,
} from './endpoint'
import { normalizeEndpointIdempotencyMetadata } from './idempotency-contract'
import { defineEndpointMethodHandlers, defineEndpointMethods } from './endpoint-methods'
import type { RuntimeEvent, RuntimeRouteEvent } from './platform'
import type { InferInput, ValidatorSchema } from './validator'

/** Augmented by Nuxt in the server type context when declarations are required. */
export interface EndpointAuthorizationConfig {}

type RouteAuthorization<Auth> = { authorization?: Auth } & (EndpointAuthorizationConfig extends {
  requireDeclaration: true
}
  ? { authorization: EndpointAuthorization }
  : Record<never, never>) &
  AuthorizationDeclarationConstraint<Auth>

type EndpointRequestInput<PARAMS, QUERY, HEADERS, BODY> = {
  params?: PARAMS
  query?: QUERY
  headers?: HEADERS
  body?: BODY
  response?: never
  responses?: never
}

// The contract carries only portable metadata. Request-time settings have no
// public per-endpoint transport yet: callbacks cannot enter build evaluation,
// and accepting the serializable settings here would silently discard them.
// The shared key union also drives JavaScript definition-time validation.
type RouteContractIdempotency = {
  [KEY in IdempotencyRouteContractForbiddenOptionKey]?: never
}

type RouteContractIdempotencyInput =
  | true
  | (Exclude<EndpointIdempotencyInput, true> & RouteContractIdempotency)

type RouteContractIdempotencyConstraint<Input> = {
  idempotency?: Input extends object ? Input & RouteContractIdempotency : Input
}

export type EndpointRouteEvent<DEFINITION extends EndpointDefinition = EndpointDefinition> =
  RuntimeEvent & {
    readonly routeDef: DEFINITION
    readonly validated: Pick<EndpointContext<DEFINITION>, 'params' | 'query' | 'headers' | 'body'>
    readonly respond: EndpointRouteResponder<DEFINITION>
    readonly bodyMediaType: EndpointContext<DEFINITION>['bodyMediaType']
    readonly responseMediaType: EndpointContext<DEFINITION>['responseMediaType']
  } & EndpointAuthorizationFields<DEFINITION> &
    StreamResponder<DEFINITION>

type CapturedRouteHandler<
  DEFINITION extends EndpointDefinition,
  ACTUAL_RETURN,
  Providers extends ContextProviders = {},
> = (
  event: EndpointRouteEvent<DEFINITION> & { readonly endpointContext: ProvidedContext<Providers> },
) => ACTUAL_RETURN | Promise<ACTUAL_RETURN>

type RouteHandlerInput<
  PARAMS,
  QUERY,
  HEADERS,
  BODY,
  RESPONSES,
  SUMMARY,
  DESCRIPTION,
  TAGS,
  IDEMPOTENCY,
  FORM,
  PAGINATION,
  DEFINITION extends EndpointDefinition,
  ACTUAL_RETURN,
  AUTHORIZATION,
  Providers extends ContextProviders,
> = {
  provide?: Providers
  name?: string
  validate?: EndpointRequestInput<PARAMS, QUERY, HEADERS, BODY>
  responses?: RESPONSES & ResponseApprovalConstraint<NoInfer<AUTHORIZATION>, NoInfer<RESPONSES>>
  params?: never
  request?: never
  response?: never
  summary?: SUMMARY
  description?: DESCRIPTION
  tags?: TAGS
  idempotency?: IDEMPOTENCY
  form?: FORM & NativeFormProjectionConstraint<FORM, QUERY, HEADERS, BODY, IDEMPOTENCY>
  pagination?: PAGINATION & PaginationContractConstraint<PAGINATION, QUERY, RESPONSES>
  handler: CapturedRouteHandler<DEFINITION, ACTUAL_RETURN, Providers>
} & RouteContractIdempotencyConstraint<IDEMPOTENCY> &
  RouteAuthorization<AUTHORIZATION>

type RuntimeMethodMetadata = {
  provide?: ContextProviders
  name?: string
  summary?: string
  description?: string
  tags?: string[]
  idempotency?: RouteContractIdempotencyInput
  authorization?: EndpointAuthorization
}

type RuntimeMethodRequest = EndpointRequestInput<
  never,
  ValidatorSchema,
  ValidatorSchema,
  ValidatorSchema | EndpointBodyMediaTypeMap
>

type RuntimeMethodDefinition = RuntimeMethodMetadata & {
  validate?: RuntimeMethodRequest
  responses?: EndpointResponsesContract
  pagination?: EndpointPaginationContract
  handler: (event: EndpointRouteEvent<any> & { readonly endpointContext: any }) => unknown
}

type RuntimeMethodsDefinition = {
  handler?: never
  authorization?: never
  name?: never
  validate?: { params?: ValidatorSchema }
  responses?: never
  get?: RuntimeMethodDefinition
  post?: RuntimeMethodDefinition
  put?: RuntimeMethodDefinition
  patch?: RuntimeMethodDefinition
  delete?: RuntimeMethodDefinition
}

type RouteMethodKey = 'get' | 'post' | 'put' | 'patch' | 'delete'

type PropertyOf<Value, Key extends PropertyKey> = Value extends unknown
  ? Key extends keyof Value
    ? Value[Key]
    : undefined
  : never

type ValidationSchemaOf<Value, Key extends PropertyKey> = PropertyOf<
  PropertyOf<Value, 'validate'>,
  Key
>

type PaginationOf<Value> = Value extends {
  pagination: infer PAGINATION extends EndpointPaginationContract
}
  ? PAGINATION
  : undefined

type PolicyProviders<Auth> = Auth extends { requires: infer P } ? P : never
type EndpointDefinitionOf<Method, Params> = {
  middlewareResponses: MergeResponseMaps<
    | ProviderResponses<PropertyOf<Method, 'provide'>>
    | ProviderResponses<PolicyProviders<PropertyOf<Method, 'authorization'>>>
  >
  name: PropertyOf<Method, 'name'>
  params: Params
  query: ApplyPaginationQuery<ValidationSchemaOf<Method, 'query'>, PaginationOf<Method>>
  headers: ValidationSchemaOf<Method, 'headers'>
  body: ValidationSchemaOf<Method, 'body'>
  responses: ApplyPaginationResponses<PropertyOf<Method, 'responses'>, PaginationOf<Method>>
  summary: PropertyOf<Method, 'summary'>
  description: PropertyOf<Method, 'description'>
  tags: PropertyOf<Method, 'tags'>
  idempotency: NormalizeEndpointIdempotencyInput<PropertyOf<Method, 'idempotency'>>
  form: PropertyOf<Method, 'form'>
  pagination: PaginationOf<Method>
  authorization: PropertyOf<Method, 'authorization'>
}

type RouteMethodKeys<Definition> = Extract<keyof Definition, RouteMethodKey>

type ResolvedEndpointDefinition<Definition, Method extends RouteMethodKeys<Definition>> =
  EndpointDefinitionOf<
    Definition[Method],
    ValidationSchemaOf<Definition, 'params'>
  > extends infer MethodDefinition extends EndpointDefinition
    ? MethodDefinition
    : never

type ResolvedRuntimeMethodDefinition<
  Params extends ValidatorSchema | undefined,
  Metadata extends RuntimeMethodMetadata,
  Request extends RuntimeMethodRequest,
  Responses extends EndpointResponsesContract | undefined,
  Pagination extends EndpointPaginationContract | undefined = undefined,
  Auth = undefined,
> = {
  name: PropertyOf<Metadata, 'name'>
  params: Params
  query: ApplyPaginationQuery<PropertyOf<Request, 'query'>, Pagination>
  headers: PropertyOf<Request, 'headers'>
  body: PropertyOf<Request, 'body'>
  responses: ApplyPaginationResponses<Responses, Pagination>
  summary: PropertyOf<Metadata, 'summary'>
  description: PropertyOf<Metadata, 'description'>
  tags: PropertyOf<Metadata, 'tags'>
  idempotency: NormalizeEndpointIdempotencyInput<PropertyOf<Metadata, 'idempotency'>>
  pagination: Pagination
  authorization: Auth
}

type RuntimeMethodHandlerReturn<
  Params extends ValidatorSchema | undefined,
  Metadata extends RuntimeMethodMetadata,
  Request extends RuntimeMethodRequest,
  Responses extends EndpointResponsesContract | undefined,
  Pagination extends EndpointPaginationContract | undefined,
  Auth extends EndpointAuthorization | undefined,
> = DeepReadonly<
  HandlerReturn<
    ResolvedRuntimeMethodDefinition<Params, Metadata, Request, Responses, Pagination, Auth>
  >
>

type InferredRuntimeMethod<
  Params extends ValidatorSchema | undefined,
  Metadata extends RuntimeMethodMetadata,
  Request extends RuntimeMethodRequest,
  Responses extends EndpointResponsesContract | undefined,
  ActualReturn,
  Pagination extends EndpointPaginationContract | undefined = undefined,
  Auth extends EndpointAuthorization | undefined = undefined,
  Providers extends ContextProviders = {},
> = Metadata &
  RouteAuthorization<Auth> & {
    provide?: Providers
    validate?: Request
    responses?: Responses & ResponseApprovalConstraint<NoInfer<Auth>, NoInfer<Responses>>
    params?: never
    request?: never
    response?: never
    pagination?: Pagination &
      PaginationContractConstraint<Pagination, PropertyOf<Request, 'query'>, Responses>
    handler: CapturedRouteHandler<
      ResolvedRuntimeMethodDefinition<Params, Metadata, Request, Responses, Pagination, Auth>,
      ActualReturn,
      Providers
    >
  }

type RouteMethodHandlerReturns<Definition> = {
  -readonly [Method in RouteMethodKeys<Definition>]-?: HandlerReturnOf<Definition[Method]>
}

type HandlerReturnOf<Value> = Value extends { handler: (...args: never[]) => infer Return }
  ? Awaited<Return>
  : never

type RouteMethodSuccessBody<Definition> = {
  [Method in RouteMethodKeys<Definition>]: EndpointHandlerSuccessBody<
    ResolvedEndpointDefinition<Definition, Method>,
    RouteMethodHandlerReturns<Definition>[Method]
  >
}[RouteMethodKeys<Definition>]

type NormalizeRouteAuthoringDefinition<Definition> = Omit<Definition, 'idempotency'> & {
  idempotency: NormalizeEndpointIdempotencyInput<PropertyOf<Definition, 'idempotency'>>
}

type NormalizeMethodRouteAuthoringDefinition<Definition> = {
  [Key in keyof Definition]: Key extends RouteMethodKey
    ? NormalizeRouteAuthoringDefinition<Definition[Key]>
    : Definition[Key]
}

export type EndpointDefinitionFromRoute<Definition, Method extends string | undefined = undefined> =
  Method extends RouteMethodKeys<Definition>
    ? ResolvedEndpointDefinition<Definition, Method>
    : EndpointDefinitionOf<Definition, ValidationSchemaOf<Definition, 'params'>>

/**
 * Cursor pagination is an NE contract constructor, so generated route types
 * overlay only the fields it creates onto the discovered base contract.
 */
export type ApplyEndpointPaginationFromRoute<
  Base extends EndpointDefinition,
  Definition,
  Method extends string | undefined = undefined,
> =
  EndpointDefinitionFromRoute<Definition, Method> extends infer Resolved extends EndpointDefinition
    ? Resolved extends { pagination: EndpointPaginationContract }
      ? Omit<Base, 'query' | 'responses' | 'pagination'> &
          Pick<Resolved, 'query' | 'responses' | 'pagination'>
      : Base
    : Base

type RawHandlerReturnFromRoute<
  Definition,
  Method extends string | undefined = undefined,
> = Method extends keyof Definition
  ? Definition[Method] extends { handler: (...args: never[]) => infer Return }
    ? Return
    : never
  : Definition extends { handler: (...args: never[]) => infer Return }
    ? Return
    : never

export type EndpointHandlerReturnFromRoute<
  Definition,
  Method extends string | undefined = undefined,
> =
  EndpointDefinitionFromRoute<Definition, Method> extends infer RouteDefinition extends
    EndpointDefinition
    ? HasEndpointResponses<RouteDefinition> extends true
      ? RawHandlerReturnFromRoute<Definition, Method>
      : WidenCapturedReturn<RawHandlerReturnFromRoute<Definition, Method>>
    : RawHandlerReturnFromRoute<Definition, Method>

type RouteSchemaInput<Schema> = Schema extends ValidatorSchema ? InferInput<Schema> : never

type EndpointRouteEventHandler<Definition, Return> = ((
  event: RuntimeRouteEvent<
    RouteSchemaInput<ValidationSchemaOf<Definition, 'body'>>,
    RouteSchemaInput<
      ApplyPaginationQuery<ValidationSchemaOf<Definition, 'query'>, PaginationOf<Definition>>
    >,
    RouteSchemaInput<ValidationSchemaOf<Definition, 'headers'>>
  >,
) => Promise<Return>) & {
  readonly '~routeDef': NormalizeRouteAuthoringDefinition<Definition>
}

export type NativeGroupHandler<Definition, Method extends RouteMethodKeys<Definition>> = (
  event: RuntimeRouteEvent<
    RouteSchemaInput<ResolvedEndpointDefinition<Definition, Method>['body']>,
    RouteSchemaInput<ResolvedEndpointDefinition<Definition, Method>['query']>,
    RouteSchemaInput<ResolvedEndpointDefinition<Definition, Method>['headers']>
  >,
) => Promise<
  EndpointHandlerSuccessBody<
    ResolvedEndpointDefinition<Definition, Method>,
    RouteMethodHandlerReturns<Definition>[Method]
  >
>

export type EndpointRouteMethodsEventHandler<
  Definition,
  SuccessBody = RouteMethodSuccessBody<Definition>,
> = ((event: RuntimeEvent) => Promise<SuccessBody>) & {
  readonly '~routeDef': NormalizeMethodRouteAuthoringDefinition<Definition>
}

type AssembledRouteDefinition<
  PARAMS extends ValidatorSchema | undefined,
  QUERY extends ValidatorSchema | undefined,
  HEADERS extends ValidatorSchema | undefined,
  BODY extends ValidatorSchema | EndpointBodyMediaTypeMap | undefined,
  RESPONSES extends EndpointResponsesContract | undefined,
  SUMMARY extends string | undefined,
  DESCRIPTION extends string | undefined,
  TAGS extends string[] | undefined,
  IDEMPOTENCY,
  FORM,
  PAGINATION,
  AUTHORIZATION,
> = AssembledEndpointContract<
  PARAMS,
  ApplyPaginationQuery<QUERY, PAGINATION>,
  HEADERS,
  BODY,
  ApplyPaginationResponses<RESPONSES, PAGINATION>,
  SUMMARY,
  DESCRIPTION,
  TAGS
> & {
  idempotency: NormalizeEndpointIdempotencyInput<IDEMPOTENCY>
  form: FORM
  pagination: PAGINATION
  authorization: AUTHORIZATION
}

type CursorPaginatedRouteHandlerInput<
  PARAMS,
  QUERY,
  HEADERS,
  BODY,
  RESPONSES,
  SUMMARY,
  DESCRIPTION,
  TAGS,
  IDEMPOTENCY,
  FORM,
  ITEM extends ValidatorSchema,
  DEFINITION extends EndpointDefinition,
  ACTUAL_RETURN,
  AUTHORIZATION,
  Providers extends ContextProviders,
> = {
  provide?: Providers
  name?: string
  validate?: EndpointRequestInput<PARAMS, QUERY, HEADERS, BODY>
  responses?: RESPONSES & ResponseApprovalConstraint<NoInfer<AUTHORIZATION>, NoInfer<RESPONSES>>
  params?: never
  request?: never
  response?: never
  summary?: SUMMARY
  description?: DESCRIPTION
  tags?: TAGS
  idempotency?: IDEMPOTENCY
  form?: FORM & NativeFormProjectionConstraint<FORM, QUERY, HEADERS, BODY, IDEMPOTENCY>
  pagination: EndpointCursorPaginationContract<ITEM> &
    PaginationContractConstraint<EndpointCursorPaginationContract<ITEM>, QUERY, RESPONSES>
  handler: CapturedRouteHandler<NoInfer<DEFINITION>, ACTUAL_RETURN, Providers>
} & RouteContractIdempotencyConstraint<IDEMPOTENCY> &
  RouteAuthorization<AUTHORIZATION>

/** Creates an H3 handler and exposes its endpoint definition for build-time route discovery. */
export function defineEndpoint<
  const PARAMS extends ValidatorSchema | undefined = undefined,
  const QUERY extends ValidatorSchema | undefined = undefined,
  const HEADERS extends ValidatorSchema | undefined = undefined,
  const BODY extends ValidatorSchema | EndpointBodyMediaTypeMap | undefined = undefined,
  const RESPONSES extends EndpointResponsesContract | undefined = undefined,
  const SUMMARY extends string | undefined = undefined,
  const DESCRIPTION extends string | undefined = undefined,
  TAGS extends string[] | undefined = undefined,
  const IDEMPOTENCY extends RouteContractIdempotencyInput | undefined = undefined,
  const FORM extends EndpointFormContract | undefined = undefined,
  const AUTHORIZATION extends EndpointAuthorization | undefined = undefined,
  const Providers extends ContextProviders = {},
  const ITEM extends ValidatorSchema = ValidatorSchema,
  DEFINITION extends EndpointDefinition = AssembledRouteDefinition<
    PARAMS,
    QUERY,
    HEADERS,
    BODY,
    RESPONSES,
    SUMMARY,
    DESCRIPTION,
    TAGS,
    IDEMPOTENCY,
    FORM,
    EndpointCursorPaginationContract<ITEM>,
    AUTHORIZATION
  >,
  const ACTUAL_RETURN extends DeepReadonly<
    AUTHORIZATION extends { approve: object }
      ? HandlerReturn<DEFINITION>
      : CursorPaginationPage<ITEM> | StatusResponse<number, unknown>
  > = DeepReadonly<
    AUTHORIZATION extends { approve: object }
      ? HandlerReturn<DEFINITION>
      : CursorPaginationPage<ITEM> | StatusResponse<number, unknown>
  >,
>(
  definition: CursorPaginatedRouteHandlerInput<
    PARAMS,
    QUERY,
    HEADERS,
    BODY,
    RESPONSES,
    SUMMARY,
    DESCRIPTION,
    TAGS,
    IDEMPOTENCY,
    FORM,
    ITEM,
    DEFINITION,
    ACTUAL_RETURN,
    AUTHORIZATION,
    Providers
  >,
): EndpointRouteEventHandler<
  CursorPaginatedRouteHandlerInput<
    PARAMS,
    QUERY,
    HEADERS,
    BODY,
    RESPONSES,
    SUMMARY,
    DESCRIPTION,
    TAGS,
    IDEMPOTENCY,
    FORM,
    ITEM,
    DEFINITION,
    ACTUAL_RETURN,
    AUTHORIZATION,
    Providers
  >,
  CursorPaginationPage<ITEM>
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
  const IDEMPOTENCY extends RouteContractIdempotencyInput | undefined = undefined,
  const FORM extends EndpointFormContract | undefined = undefined,
  const PAGINATION extends EndpointPaginationContract | undefined = undefined,
  const AUTHORIZATION extends EndpointAuthorization | undefined = undefined,
  const Providers extends ContextProviders = {},
  DEFINITION extends EndpointDefinition = AssembledRouteDefinition<
    PARAMS,
    QUERY,
    HEADERS,
    BODY,
    RESPONSES,
    SUMMARY,
    DESCRIPTION,
    TAGS,
    IDEMPOTENCY,
    FORM,
    PAGINATION,
    AUTHORIZATION
  >,
  const ACTUAL_RETURN extends DeepReadonly<
    HandlerReturn<
      AssembledRouteDefinition<
        PARAMS,
        QUERY,
        HEADERS,
        BODY,
        RESPONSES,
        SUMMARY,
        DESCRIPTION,
        TAGS,
        IDEMPOTENCY,
        FORM,
        PAGINATION,
        AUTHORIZATION
      >
    >
  > = DeepReadonly<
    HandlerReturn<
      AssembledRouteDefinition<
        PARAMS,
        QUERY,
        HEADERS,
        BODY,
        RESPONSES,
        SUMMARY,
        DESCRIPTION,
        TAGS,
        IDEMPOTENCY,
        FORM,
        PAGINATION,
        AUTHORIZATION
      >
    >
  >,
  const ROUTE_DEFINITION extends Record<string, unknown> & {
    idempotency?: RouteContractIdempotencyInput
  } = Record<never, never>,
>(
  definition: ROUTE_DEFINITION &
    RouteHandlerInput<
      PARAMS,
      QUERY,
      HEADERS,
      BODY,
      RESPONSES,
      SUMMARY,
      DESCRIPTION,
      TAGS,
      IDEMPOTENCY,
      FORM,
      PAGINATION,
      DEFINITION,
      ACTUAL_RETURN,
      AUTHORIZATION,
      Providers
    > & { pagination?: never },
): EndpointRouteEventHandler<
  ROUTE_DEFINITION &
    RouteHandlerInput<
      PARAMS,
      QUERY,
      HEADERS,
      BODY,
      RESPONSES,
      SUMMARY,
      DESCRIPTION,
      TAGS,
      IDEMPOTENCY,
      FORM,
      PAGINATION,
      DEFINITION,
      ACTUAL_RETURN,
      AUTHORIZATION,
      Providers
    > & {
      idempotency: NormalizeEndpointIdempotencyInput<IDEMPOTENCY>
      form: FORM
      pagination: PAGINATION
    },
  EndpointHandlerSuccessBody<
    DEFINITION,
    HasEndpointResponses<DEFINITION> extends true
      ? ACTUAL_RETURN
      : WidenCapturedReturn<ACTUAL_RETURN>
  >
>
export function defineEndpoint<
  const Params extends ValidatorSchema | undefined = undefined,
  const GetProviders extends ContextProviders = {},
  const GetMetadata extends RuntimeMethodMetadata = Record<never, never>,
  const GetRequest extends RuntimeMethodRequest = Record<never, never>,
  const GetResponses extends EndpointResponsesContract | undefined = undefined,
  const GetPagination extends EndpointPaginationContract | undefined = undefined,
  const GetAuth extends EndpointAuthorization | undefined = undefined,
  const GetReturn extends RuntimeMethodHandlerReturn<
    Params,
    GetMetadata,
    GetRequest,
    GetResponses,
    GetPagination,
    GetAuth
  > = RuntimeMethodHandlerReturn<
    Params,
    GetMetadata,
    GetRequest,
    GetResponses,
    GetPagination,
    GetAuth
  >,
  const PostProviders extends ContextProviders = {},
  const PostMetadata extends RuntimeMethodMetadata = Record<never, never>,
  const PostRequest extends RuntimeMethodRequest = Record<never, never>,
  const PostResponses extends EndpointResponsesContract | undefined = undefined,
  const PostAuth extends EndpointAuthorization | undefined = undefined,
  const PostReturn extends RuntimeMethodHandlerReturn<
    Params,
    PostMetadata,
    PostRequest,
    PostResponses,
    undefined,
    PostAuth
  > = RuntimeMethodHandlerReturn<
    Params,
    PostMetadata,
    PostRequest,
    PostResponses,
    undefined,
    PostAuth
  >,
  const PutProviders extends ContextProviders = {},
  const PutMetadata extends RuntimeMethodMetadata = Record<never, never>,
  const PutRequest extends RuntimeMethodRequest = Record<never, never>,
  const PutResponses extends EndpointResponsesContract | undefined = undefined,
  const PutAuth extends EndpointAuthorization | undefined = undefined,
  const PutReturn extends RuntimeMethodHandlerReturn<
    Params,
    PutMetadata,
    PutRequest,
    PutResponses,
    undefined,
    PutAuth
  > = RuntimeMethodHandlerReturn<Params, PutMetadata, PutRequest, PutResponses, undefined, PutAuth>,
  const PatchProviders extends ContextProviders = {},
  const PatchMetadata extends RuntimeMethodMetadata = Record<never, never>,
  const PatchRequest extends RuntimeMethodRequest = Record<never, never>,
  const PatchResponses extends EndpointResponsesContract | undefined = undefined,
  const PatchAuth extends EndpointAuthorization | undefined = undefined,
  const PatchReturn extends RuntimeMethodHandlerReturn<
    Params,
    PatchMetadata,
    PatchRequest,
    PatchResponses,
    undefined,
    PatchAuth
  > = RuntimeMethodHandlerReturn<
    Params,
    PatchMetadata,
    PatchRequest,
    PatchResponses,
    undefined,
    PatchAuth
  >,
  const DeleteProviders extends ContextProviders = {},
  const DeleteMetadata extends RuntimeMethodMetadata = Record<never, never>,
  const DeleteRequest extends RuntimeMethodRequest = Record<never, never>,
  const DeleteResponses extends EndpointResponsesContract | undefined = undefined,
  const DeleteAuth extends EndpointAuthorization | undefined = undefined,
  const DeleteReturn extends RuntimeMethodHandlerReturn<
    Params,
    DeleteMetadata,
    DeleteRequest,
    DeleteResponses,
    undefined,
    DeleteAuth
  > = RuntimeMethodHandlerReturn<
    Params,
    DeleteMetadata,
    DeleteRequest,
    DeleteResponses,
    undefined,
    DeleteAuth
  >,
  const Definition extends Record<string, unknown> = Record<never, never>,
>(
  definition: Definition & {
    /** A method group contains handlers only inside method entries. */
    handler?: never
    provide?: never
    authorization?: never
    /** A name identifies one HTTP method, so declare it inside the method entry. */
    name?: never
    validate?: {
      params?: Params
      response?: never
      responses?: never
      query?: never
      headers?: never
      body?: never
    }
    idempotency?: RouteContractIdempotencyInput
    /** A method group has no root pagination contract. */
    pagination?: never
    /** Responses are per method: declare them inside each method entry. */
    responses?: never
    params?: never
    request?: never
    response?: never
    get?: InferredRuntimeMethod<
      Params,
      GetMetadata,
      GetRequest,
      GetResponses,
      GetReturn,
      GetPagination,
      GetAuth,
      GetProviders
    >
    post?: InferredRuntimeMethod<
      Params,
      PostMetadata,
      PostRequest,
      PostResponses,
      PostReturn,
      undefined,
      PostAuth,
      PostProviders
    >
    put?: InferredRuntimeMethod<
      Params,
      PutMetadata,
      PutRequest,
      PutResponses,
      PutReturn,
      undefined,
      PutAuth,
      PutProviders
    >
    patch?: InferredRuntimeMethod<
      Params,
      PatchMetadata,
      PatchRequest,
      PatchResponses,
      PatchReturn,
      undefined,
      PatchAuth,
      PatchProviders
    >
    delete?: InferredRuntimeMethod<
      Params,
      DeleteMetadata,
      DeleteRequest,
      DeleteResponses,
      DeleteReturn,
      undefined,
      DeleteAuth,
      DeleteProviders
    >
    /** Derived from the `get` entry with the body dropped. */
    head?: never
    /** Answered as `204` with an `Allow` header for the declared methods. */
    options?: never
    /** Not routed on this support line. */
    connect?: never
    /** Not routed on this support line. */
    trace?: never
  },
  // A root handler selects a single route. Exclude the group overload by arity
  // so TypeScript reports errors against the matching single-route signature.
  ...invalidRootHandler: Definition extends { handler: unknown } ? [never] : []
): EndpointRouteMethodsEventHandler<
  Definition & {
    validate?: { params?: Params }
    get?: InferredRuntimeMethod<
      Params,
      GetMetadata,
      GetRequest,
      GetResponses,
      GetReturn,
      GetPagination,
      GetAuth,
      GetProviders
    >
    post?: InferredRuntimeMethod<
      Params,
      PostMetadata,
      PostRequest,
      PostResponses,
      PostReturn,
      undefined,
      PostAuth,
      PostProviders
    >
    put?: InferredRuntimeMethod<
      Params,
      PutMetadata,
      PutRequest,
      PutResponses,
      PutReturn,
      undefined,
      PutAuth,
      PutProviders
    >
    patch?: InferredRuntimeMethod<
      Params,
      PatchMetadata,
      PatchRequest,
      PatchResponses,
      PatchReturn,
      undefined,
      PatchAuth,
      PatchProviders
    >
    delete?: InferredRuntimeMethod<
      Params,
      DeleteMetadata,
      DeleteRequest,
      DeleteResponses,
      DeleteReturn,
      undefined,
      DeleteAuth,
      DeleteProviders
    >
  },
  RouteMethodSuccessBody<Definition>
>
export function defineEndpoint(
  definition: RuntimeMethodsDefinition | RuntimeMethodDefinition,
  ..._invalidRootHandler: never[]
): unknown {
  if ('handler' in definition && typeof definition.handler === 'function') {
    const contract = toEndpointDefinition(definition)
    const endpoint = createEndpoint(contract)
    return Object.assign(defineEndpointHandler(endpoint, routeCallback(definition, contract)), {
      '~routeDef': definition,
    })
  }

  const methodsDefinition = definition as RuntimeMethodsDefinition
  assertEndpointAuthoringShape(methodsDefinition, 'shared')
  if ('name' in methodsDefinition) {
    throw new TypeError(
      'A method-group endpoint cannot declare a root name. Declare name inside each method entry.',
    )
  }
  const endpoints: Record<string, unknown> = {}
  const handlers: Record<string, (context: EndpointContext<any>) => unknown> = {}
  for (const method of ['get', 'post', 'put', 'patch', 'delete'] as const) {
    const entry = methodsDefinition[method]
    if (!entry) continue
    const contract = toEndpointDefinition(entry, definition.validate?.params, 'method')
    endpoints[method] = createEndpoint(contract)
    handlers[method] = routeCallback(entry, contract)
  }
  return Object.assign(
    defineEndpointMethodHandlers(defineEndpointMethods(endpoints as never), handlers as never),
    { '~routeDef': definition },
  ) as EndpointRouteMethodsEventHandler<RuntimeMethodsDefinition>
}

function routeCallback(definition: RuntimeMethodDefinition, contract: EndpointDefinition) {
  const resolve = definition.provide && prepareProviders(definition.provide)
  return async (context: EndpointContext<any>) => {
    const event = toEndpointRouteEvent(context, contract)
    return definition.handler(
      Object.assign(event, { endpointContext: resolve ? await resolve(context.event) : {} }),
    )
  }
}

function toEndpointRouteEvent<DEFINITION extends EndpointDefinition>(
  context: EndpointContext<DEFINITION>,
  routeDef: DEFINITION,
): EndpointRouteEvent<DEFINITION> {
  const response = routeDef.responses?.[200]
  return Object.assign(context.event, {
    ...(isMediaResponseContract(response) && response.events
      ? {
          stream: streamResponder(response, streamSignal(context.event, context.request), () =>
            terminateFailedStream(context.event),
          ),
        }
      : {}),
    ...('authorize' in context ? { authorize: context.authorize } : {}),
    routeDef,
    validated: {
      params: context.params,
      query: context.query,
      headers: context.headers,
      body: context.body,
    },
    respond: context.respond,
    bodyMediaType: context.bodyMediaType,
    responseMediaType: context.responseMediaType,
  }) as EndpointRouteEvent<DEFINITION>
}

function createEndpoint(definition: EndpointDefinition): DefinedEndpoint<EndpointDefinition> {
  validateEndpointDefinition(definition)
  const options = routeHandlerRuntimeOptions(definition)
  const { idempotency, ...contract } = definition
  const endpoint = new DefinedEndpoint(contract, options)
  return idempotency
    ? endpoint.idempotency({
        headerName: idempotency.headerName,
        required: idempotency.required,
      })
    : endpoint
}

function routeHandlerRuntimeOptions(definition: EndpointDefinition): EndpointRuntimeOptions {
  return {
    validation: { response: definition.responses !== undefined },
    deferIdempotencyFingerprintValidation: true,
  }
}

function toEndpointDefinition(
  definition: RuntimeMethodDefinition,
  params: ValidatorSchema | undefined = definition.validate?.params,
  definitionLocation: 'single' | 'method' = 'single',
): EndpointDefinition {
  assertEndpointAuthoringShape(definition, definitionLocation)
  const {
    handler: _handler,
    provide,
    validate,
    authorization,
    responses: authoredResponses,
    ...metadata
  } = definition
  const query = validate?.query
  const responses = normalizeResponses(authoredResponses)
  const providers = [
    ...Object.values(provide ?? {}),
    ...Object.values(authorization && authorization !== 'public' ? authorization.requires : {}),
  ]
  const middlewareResponses = mergeProviderResponses(
    ...providers.map((provider) => provider.responses),
  )
  assertCompatibleProviderResponses(middlewareResponses, responses, 'endpoint responses')
  const contract: EndpointDefinition = {
    ...metadata,
    ...(providers.length ? { middlewareResponses } : {}),
    authorization: normalizeEndpointAuthorization(authorization),
    idempotency: normalizeEndpointIdempotencyMetadata(metadata.idempotency),
    params,
    query,
    headers: validate?.headers,
    body: validate?.body,
    responses,
  }
  if (metadata.pagination?.kind === 'cursor') {
    const paginated = applyCursorPaginationContract(query, responses, metadata.pagination)
    contract.query = paginated.query
    contract.responses = paginated.responses as EndpointResponsesContract
  }
  return contract
}

function assertEndpointAuthoringShape(
  definition: Record<string, unknown>,
  definitionLocation: 'single' | 'shared' | 'method',
): void {
  if (definitionLocation === 'shared' && 'provide' in definition)
    throw new TypeError('Declare provide inside each method entry.')
  if (definitionLocation === 'shared' && 'responses' in definition) {
    throw new TypeError(
      'A method-group endpoint must declare `responses` inside each method entry.',
    )
  }
  for (const removed of ['params', 'request', 'response']) {
    if (removed in definition) {
      throw new TypeError(
        `Endpoint contract \`${removed}\` is not supported. Declare input schemas under \`validate\` and status responses under \`responses\`.`,
      )
    }
  }
  if (definitionLocation === 'shared' && 'authorization' in definition) {
    throw new TypeError(
      'A method-group endpoint must declare authorization inside each method entry.',
    )
  }
  const validate = definition.validate
  if (validate === undefined) return
  if (typeof validate !== 'object' || validate === null || Array.isArray(validate)) {
    throw new TypeError('Endpoint contract `validate` must be an object.')
  }
  const allowed = new Set(
    definitionLocation === 'single'
      ? ['params', 'query', 'headers', 'body']
      : definitionLocation === 'shared'
        ? ['params']
        : ['query', 'headers', 'body'],
  )
  const unknown = Object.keys(validate).find((key) => !allowed.has(key))
  if (unknown === 'response' || unknown === 'responses') {
    throw new TypeError(
      'Declare status schemas under `responses` alongside `validate` in the method handler.',
    )
  }
  if (unknown !== undefined) {
    throw new TypeError(
      `Endpoint contract validate field \`${unknown}\` is not supported in this location.`,
    )
  }
}

function normalizeResponses(
  response: ValidatorSchema | EndpointResponsesContract | undefined,
): EndpointResponsesContract | undefined {
  if (!response) return undefined
  return isValidatorSchema(response) ? { 200: response } : response
}

function isValidatorSchema(value: unknown): value is ValidatorSchema {
  return (
    typeof value === 'object' &&
    value !== null &&
    ('~standard' in value || 'parse' in value || 'ast' in value)
  )
}
