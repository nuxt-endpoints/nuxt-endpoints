import { isBodyMediaTypeMap } from './body-media-type'
import type { EndpointDefinition, EndpointResponsesContract, ResponseContract } from './contract'
import { isPathParamSegment, pathParamNames, replacePathParams } from './path-template'
import { isMediaResponseContract, mediaSchemaFor, mediaTypesOf } from './response'
import {
  createJsonSchemaContext,
  getJsonSchemaComponents,
  inspectJsonSchemaObject,
  inspectValidatorInputObject,
  isOptionalSchema,
  toJsonSchema,
} from './validator'
import type { JsonSchema, JsonSchemaConversionContext } from './validator'

export type OpenApiDocument = {
  openapi: '3.1.0'
  info: {
    title: string
    version: string
    [key: string]: unknown
  }
  jsonSchemaDialect?: string
  servers?: OpenApiServer[]
  externalDocs?: OpenApiExternalDocs
  tags?: OpenApiTag[]
  security?: OpenApiSecurityRequirement[]
  components?: OpenApiComponents
  paths: Record<string, Record<string, OpenApiOperation>>
  webhooks?: Record<string, Record<string, OpenApiOperation>>
  [key: string]: unknown
}

export type OpenApiDocumentPatch = {
  info?: Partial<OpenApiDocument['info']>
  components?: OpenApiComponents
  paths?: Record<string, Record<string, Record<string, unknown>>>
  [key: string]: unknown
}

export type OpenApiDocumentOptions = {
  title?: string
  version?: string
  document?: OpenApiDocumentPatch
  extend?: (document: OpenApiDocument) => void
  authorizationExtension?: boolean
}

type OpenApiServer = {
  url: string
  description?: string
  variables?: Record<string, unknown>
  [key: string]: unknown
}

type OpenApiExternalDocs = {
  url: string
  description?: string
  [key: string]: unknown
}

type OpenApiTag = {
  name: string
  description?: string
  externalDocs?: OpenApiExternalDocs
  [key: string]: unknown
}

type OpenApiSecurityRequirement = Record<string, string[]>

export type OpenApiComponents = {
  schemas?: Record<string, JsonSchema>
  responses?: Record<string, unknown>
  parameters?: Record<string, unknown>
  examples?: Record<string, unknown>
  requestBodies?: Record<string, unknown>
  headers?: Record<string, unknown>
  securitySchemes?: Record<string, unknown>
  links?: Record<string, unknown>
  callbacks?: Record<string, unknown>
  pathItems?: Record<string, unknown>
  [key: string]: unknown
}

type OpenApiOperation = {
  operationId: string
  summary?: string
  description?: string
  tags?: string[]
  externalDocs?: OpenApiExternalDocs
  deprecated?: boolean
  security?: OpenApiSecurityRequirement[]
  servers?: OpenApiServer[]
  parameters?: OpenApiParameter[]
  requestBody?: {
    required?: boolean
    description?: string
    content: Record<string, OpenApiMediaType>
    [key: string]: unknown
  }
  responses: Record<string, OpenApiResponse>
  callbacks?: Record<string, unknown>
  [key: string]: unknown
}

type OpenApiMediaType = {
  schema: JsonSchema
  example?: unknown
  examples?: Record<string, unknown>
  encoding?: Record<string, unknown>
  [key: string]: unknown
}

type OpenApiResponse = {
  description: string
  headers?: Record<
    string,
    {
      schema: JsonSchema
      [key: string]: unknown
    }
  >
  content: {
    [contentType: string]: OpenApiMediaType
  }
  links?: Record<string, unknown>
  [key: string]: unknown
}

export type OpenApiRoute = {
  path: string
  method: string
  definition: EndpointDefinition
  serverResponseMaps?: readonly EndpointResponsesContract[]
}

export function createOpenApiDocument(
  endpoints: OpenApiRoute[],
  options: OpenApiDocumentOptions = {},
): OpenApiDocument {
  const paths: OpenApiDocument['paths'] = {}
  const schemaContext = createJsonSchemaContext()
  const operations = new Set<string>()
  let securitySchemes: OpenApiComponents['securitySchemes']

  for (const endpoint of endpoints) {
    const operationId = fallbackOperationId(endpoint)
    if (operations.has(operationId)) {
      throw new Error(`Duplicate endpoint operation: ${operationId}`)
    }
    operations.add(operationId)

    const authorization = endpoint.definition.authorization
    const metadata = authorization && authorization !== 'public' ? authorization.openApi : undefined
    const descriptions = metadata?.description ? [metadata.description] : []
    const security =
      authorization === 'public'
        ? []
        : metadata?.http?.security?.length
          ? metadata.http.security.map((requirement) =>
              Object.fromEntries(
                Object.entries(requirement).map(([scheme, scopes]) => [scheme, [...scopes]]),
              ),
            )
          : undefined
    if (metadata?.http?.securitySchemes)
      securitySchemes = { ...securitySchemes, ...metadata.http.securitySchemes }

    const responses = createResponses(
      endpoint.definition,
      schemaContext,
      endpoint.serverResponseMaps,
    )
    if (responses['403'] && descriptions.length) {
      responses['403'].description = [responses['403'].description, ...descriptions].join('\n\n')
    }
    const path = openApiPath(endpoint.path)
    paths[path] ||= {}
    paths[path][endpoint.method] = omitUndefined({
      operationId,
      summary: endpoint.definition.summary,
      description:
        [endpoint.definition.description, ...descriptions].filter(Boolean).join('\n\n') ||
        endpoint.definition.description,
      security,
      'x-ne-authorization':
        options.authorizationExtension && authorization
          ? authorization === 'public'
            ? 'public'
            : authorization.id
          : undefined,
      tags: endpoint.definition.tags,
      parameters: createParameters(endpoint, schemaContext),
      requestBody: createRequestBody(endpoint.definition, schemaContext),
      responses,
    })
  }

  const document = deepMergeOpenApiObject(
    omitUndefined({
      openapi: '3.1.0',
      info: {
        title: options.title || 'Nuxt Endpoints API',
        version: options.version || '0.1.0',
      },
      components: securitySchemes
        ? { ...getJsonSchemaComponents(schemaContext), securitySchemes }
        : getJsonSchemaComponents(schemaContext),
      paths,
    }),
    options.document,
  ) as OpenApiDocument

  options.extend?.(document)

  return document
}

function openApiPath(path: string): string {
  return replacePathParams(path, (name) => `{${name}}`)
}

function fallbackOperationId(endpoint: OpenApiRoute): string {
  const parts = endpoint.path
    .split('/')
    .filter(Boolean)
    .map((part) => {
      return isPathParamSegment(part) ? `by-${part.slice(1)}` : part
    })

  return toCamelIdentifier([endpoint.method, ...parts].join('-'))
}

function toCamelIdentifier(value: string): string {
  const parts = value
    .split(/[^a-zA-Z0-9]+/)
    .map((part) => part.trim())
    .filter(Boolean)

  const [first = 'operation', ...rest] = parts
  return [
    first.toLowerCase(),
    ...rest.map((part) => `${part.charAt(0).toUpperCase()}${part.slice(1)}`),
  ].join('')
}

function createParameters(
  endpoint: OpenApiRoute,
  schemaContext: JsonSchemaConversionContext,
): OpenApiParameter[] | undefined {
  const parameters: OpenApiParameter[] = [
    ...createParameterList(
      endpoint.definition.params,
      'path',
      pathParamNames(endpoint.path),
      schemaContext,
    ),
    ...createParameterList(endpoint.definition.query, 'query', [], schemaContext),
    ...createParameterList(endpoint.definition.headers, 'header', [], schemaContext),
  ]

  const idempotency = endpoint.definition.idempotency
  if (idempotency) {
    const headerInspection = endpoint.definition.headers
      ? inspectValidatorInputObject(endpoint.definition.headers)
      : undefined
    if (headerInspection && !headerInspection.inspectable) {
      throw new Error(
        `Endpoint ${endpoint.method.toUpperCase()} ${endpoint.path} uses idempotency with a headers schema whose fixed properties cannot be inspected. Provide a JSON-Schema-convertible object schema so header collisions can be checked.`,
      )
    }
    const duplicate = headerInspection
      ? Object.keys(headerInspection.properties).some(
          (name) => name.toLowerCase() === idempotency.headerName.toLowerCase(),
        )
      : false
    if (duplicate) {
      throw new Error(
        `Endpoint ${endpoint.method.toUpperCase()} ${endpoint.path} declares ${idempotency.headerName} twice through headers and idempotency metadata`,
      )
    }
    parameters.push({
      name: idempotency.headerName,
      in: 'header',
      required: idempotency.required,
      description: 'Client-provided idempotency key used to coordinate request replay.',
      schema: { type: 'string', minLength: 1, maxLength: 255 },
    })
  }

  return parameters.length > 0 ? parameters : undefined
}

type OpenApiParameter = {
  name: string
  in: 'path' | 'query' | 'header'
  required?: boolean
  schema: JsonSchema
  [key: string]: unknown
}

function createParameterList(
  schema: EndpointDefinition['params'],
  location: OpenApiParameter['in'],
  fallbackNames: string[] = [],
  schemaContext: JsonSchemaConversionContext,
): OpenApiParameter[] {
  const objectSchema = schema ? toJsonSchema(schema, schemaContext, { mode: 'input' }) : {}
  const inspection = inspectJsonSchemaObject(objectSchema, getJsonSchemaComponents(schemaContext))
  const properties = inspection.properties
  const required = inspection.required
  const names = unique([...fallbackNames, ...Object.keys(properties)])

  return names.map((name) => {
    return {
      name,
      in: location,
      required: location === 'path' ? true : required.includes(name),
      schema: properties[name] || {},
    }
  })
}

function createRequestBody(
  definition: EndpointDefinition,
  schemaContext: JsonSchemaConversionContext,
): OpenApiOperation['requestBody'] {
  if (!definition.body) {
    return undefined
  }

  if (isBodyMediaTypeMap(definition.body)) {
    // A media-type map contract always requires a body: the request must
    // match one of its declared media types (see the 415 behavior at
    // request time), so there is no "optional" member to reflect here.
    return {
      required: true,
      content: Object.fromEntries(
        Object.entries(definition.body).map(([mediaType, member]) => [
          mediaType,
          {
            // An unparsed member declares a media type and nothing about its
            // payload, so it is documented the way OpenAPI documents bytes.
            schema:
              member === true
                ? { type: 'string', contentEncoding: 'binary' }
                : toJsonSchema(member, schemaContext, { mode: 'input' }),
          },
        ]),
      ),
    }
  }

  return {
    required: !isOptionalSchema(definition.body),
    content: {
      'application/json': {
        schema: toJsonSchema(definition.body, schemaContext, { mode: 'input' }),
      },
    },
  }
}

// Preserve each producer until the final projection. OpenAPI groups by status,
// whereas wire consumers must pair a body with that producer's headers.
export function declaredResponseMaps(
  definition: EndpointDefinition,
  serverResponseMaps: readonly EndpointResponsesContract[],
) {
  const responses = normalizeResponses(definition)
  const middleware = Object.fromEntries(
    Object.entries(definition.middlewareResponses ?? {}).filter(
      ([status]) => !(status in responses) && !serverResponseMaps.some((map) => status in map),
    ),
  )
  return [responses, middleware, ...serverResponseMaps]
}

export function createResponses(
  definition: EndpointDefinition,
  schemaContext: JsonSchemaConversionContext,
  serverResponseMaps: readonly EndpointResponsesContract[] = [],
): OpenApiOperation['responses'] {
  const generated: OpenApiOperation['responses'] = {}
  for (const responseMap of declaredResponseMaps(definition, serverResponseMaps)) {
    for (const [status, response] of Object.entries(responseMap)) {
      mergeOpenApiResponse(
        generated,
        status,
        createDeclaredOpenApiResponse(response, schemaContext),
      )
    }
  }

  // The framework answers some requests itself, and a document that lists only
  // the statuses an author wrote down is incomplete in a way a consumer cannot
  // detect. Every generated status is merged in, never overwritten: an author
  // who also declared that status keeps their schema alongside this one.
  for (const { status, description, mediaType, schema } of frameworkResponses(definition)) {
    mergeOpenApiResponse(
      generated,
      status,
      {
        description,
        content: {
          [mediaType]: {
            schema,
          },
        },
      },
      status === 403 ? 'anyOf' : 'oneOf',
    )
  }

  return generated
}

export function createDeclaredOpenApiResponse(
  response: ResponseContract,
  schemaContext: JsonSchemaConversionContext,
): OpenApiResponse {
  return omitUndefined({
    description: responseDescription(response),
    headers: responseHeaders(response, schemaContext),
    content: Object.fromEntries(
      responseContentTypes(response).map((contentType) => [
        contentType,
        { schema: responseSchema(response, contentType, schemaContext) },
      ]),
    ),
  })
}

function mergeOpenApiResponse(
  responses: OpenApiOperation['responses'],
  status: string | number,
  incoming: OpenApiResponse,
  schemaCombination: 'anyOf' | 'oneOf' = 'oneOf',
): void {
  const existing = responses[status]
  if (!existing) {
    responses[status] = incoming
    return
  }

  const content = { ...existing.content }
  for (const [mediaType, incomingMedia] of Object.entries(incoming.content)) {
    const existingMedia = content[mediaType]
    content[mediaType] = existingMedia
      ? {
          ...existingMedia,
          schema: { [schemaCombination]: [existingMedia.schema, incomingMedia.schema] },
        }
      : incomingMedia
  }

  const headers = { ...existing.headers }
  for (const [name, incomingHeader] of Object.entries(incoming.headers ?? {})) {
    const existingHeader = Object.entries(headers).find(
      ([existingName]) => existingName.toLowerCase() === name.toLowerCase(),
    )
    if (existingHeader) {
      headers[existingHeader[0]] = {
        ...existingHeader[1],
        schema: { oneOf: [existingHeader[1].schema, incomingHeader.schema] },
      }
    } else {
      headers[name] = incomingHeader
    }
  }

  responses[status] = omitUndefined({
    ...existing,
    description: existing.description,
    headers: Object.keys(headers).length > 0 ? headers : undefined,
    content,
  })
}

type FrameworkResponse = {
  status: number
  description: string
  mediaType: string
  schema: JsonSchema
}

/**
 * The responses the runtime can produce without the handler being involved.
 * Each is derived from the contract alone, so the document says exactly what
 * this endpoint's configuration makes reachable: a `400` once anything is
 * validated, a `415` for a media-type-map body, a `406` when the endpoint
 * negotiates, and the idempotency trio.
 *
 * These describe the default bodies. An endpoint or application that replaces
 * them through `onValidationError` is describing its own shapes, and should
 * declare those statuses in the contract - where they merge with these rather
 * than being hidden by them.
 */
export function frameworkResponses(definition: EndpointDefinition): readonly FrameworkResponse[] {
  const responses: FrameworkResponse[] = []

  if (definition.params || definition.query || definition.headers || definition.body) {
    responses.push({
      status: 400,
      description: 'Request validation failure',
      mediaType: 'application/json',
      schema: requestFailureSchema(400, 'Validation Error'),
    })
  }

  if (definition.body && isBodyMediaTypeMap(definition.body)) {
    responses.push({
      status: 415,
      description: 'The request Content-Type is not declared by this endpoint',
      mediaType: 'application/json',
      schema: requestFailureSchema(415, 'Unsupported Media Type'),
    })
  }

  if (negotiatedMediaTypes(definition).length > 1) {
    responses.push({
      status: 406,
      description: 'No declared media type is acceptable to the request',
      mediaType: 'application/json',
      schema: requestFailureSchema(406, 'Not Acceptable'),
    })
  }

  if (
    definition.idempotency ||
    (definition.authorization && definition.authorization !== 'public')
  ) {
    responses.push({
      status: 403,
      description: 'Forbidden by the endpoint or replay authorization policy',
      mediaType: 'application/json',
      schema: {
        type: 'object',
        required: ['statusCode'],
        properties: {
          statusCode: { type: 'integer', enum: [403] },
          statusMessage: { type: 'string' },
        },
      },
    })
  }

  if (definition.idempotency) {
    for (const status of [400, 409, 422] as const) {
      responses.push({
        status,
        description: 'Idempotency request failure',
        mediaType: 'application/problem+json',
        schema: idempotencyProblemSchema(status, definition.idempotency.required),
      })
    }
  }

  return responses
}

// Mirrors `defaultValidationErrorResponse` in endpoint.ts. The two are kept in
// step by the integration test that reads a real failure response and compares
// it against the generated document.
function requestFailureSchema(status: number, statusMessage: string): JsonSchema {
  return {
    type: 'object',
    required: ['statusCode', 'statusMessage', 'data'],
    properties: {
      statusCode: { type: 'integer', enum: [status] },
      statusMessage: { type: 'string', enum: [statusMessage] },
      data: { type: 'object' },
    },
  }
}

// Successful statuses only, matching the runtime's negotiation scope.
function negotiatedMediaTypes(definition: EndpointDefinition): readonly string[] {
  const responses = normalizeResponses(definition)
  const offered: string[] = []
  for (const [status, contract] of Object.entries(responses)) {
    const parsed = Number(status)
    if (!Number.isInteger(parsed) || parsed < 200 || parsed >= 300) {
      continue
    }
    if (!isMediaResponseContract(contract)) {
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

function idempotencyProblemSchema(status: 400 | 409 | 422, required: boolean): JsonSchema {
  const codes =
    status === 400
      ? required
        ? ['IDEMPOTENCY_KEY_REQUIRED', 'IDEMPOTENCY_KEY_INVALID']
        : ['IDEMPOTENCY_KEY_INVALID']
      : status === 409
        ? ['IDEMPOTENCY_REQUEST_IN_FLIGHT', 'IDEMPOTENCY_LEASE_LOST']
        : ['IDEMPOTENCY_KEY_REUSED']
  const title =
    status === 400 ? 'Bad Request' : status === 409 ? 'Conflict' : 'Unprocessable Content'

  return {
    type: 'object',
    additionalProperties: false,
    required: ['type', 'title', 'status', 'detail', 'code'],
    properties: {
      type: { type: 'string', enum: ['about:blank'] },
      title: { type: 'string', enum: [title] },
      status: { type: 'integer', enum: [status] },
      detail: { type: 'string' },
      code: { type: 'string', enum: codes },
    },
  }
}

function normalizeResponses(definition: EndpointDefinition): EndpointResponsesContract {
  return definition.responses ?? {}
}

function responseDescription(response: ResponseContract): string {
  if (
    typeof response === 'object' &&
    response !== null &&
    'description' in response &&
    typeof response.description === 'string'
  ) {
    return response.description
  }
  return 'Response'
}

function responseSchema(
  response: ResponseContract,
  contentType: string,
  schemaContext: JsonSchemaConversionContext,
): JsonSchema {
  // A media response declares no validated body. Its optional `schema` is
  // documentation the author opted into, per media type; without one, that
  // representation is described the way OpenAPI describes opaque bytes.
  if (isMediaResponseContract(response)) {
    const declared = mediaSchemaFor(response, contentType)
    const schema: JsonSchema = declared
      ? toJsonSchema(declared, schemaContext, { mode: 'output' })
      : { type: 'string', contentEncoding: 'binary' }
    if (response.events)
      return {
        ...(typeof schema === 'object' ? schema : { allOf: [schema] }),
        'x-ne-sse-events': Object.fromEntries(
          Object.entries(response.events).map(([name, event]) => [
            name,
            toJsonSchema(event, schemaContext, { mode: 'output' }),
          ]),
        ),
      }
    return schema
  }
  if (typeof response === 'object' && response !== null && 'body' in response) {
    return toJsonSchema(response.body, schemaContext, { mode: 'output' })
  }
  return toJsonSchema(response, schemaContext, { mode: 'output' })
}

function responseContentTypes(response: ResponseContract): readonly string[] {
  if (isMediaResponseContract(response)) {
    return mediaTypesOf(response)
  }
  return [responseContentType(response)]
}

function responseContentType(response: ResponseContract): string {
  if (
    typeof response === 'object' &&
    response !== null &&
    'contentType' in response &&
    typeof response.contentType === 'string'
  ) {
    return response.contentType
  }
  return 'application/json'
}

function responseHeaders(
  response: ResponseContract,
  schemaContext: JsonSchemaConversionContext,
): Record<string, { schema: JsonSchema }> | undefined {
  if (
    typeof response !== 'object' ||
    response === null ||
    !('headers' in response) ||
    !response.headers
  ) {
    return undefined
  }

  const headers = Object.fromEntries(
    Object.entries(response.headers).map(([name, schema]) => {
      return [name, { schema: toJsonSchema(schema, schemaContext, { mode: 'output' }) }]
    }),
  )
  return Object.keys(headers).length > 0 ? headers : undefined
}

function unique(values: string[]): string[] {
  return values.filter((value, index) => values.indexOf(value) === index)
}

function deepMergeOpenApiObject<T extends Record<string, unknown>>(
  target: T,
  source: Record<string, unknown> | undefined,
): T {
  if (!source) {
    return target
  }

  for (const [key, sourceValue] of Object.entries(source)) {
    if (sourceValue === undefined) {
      continue
    }

    const targetValue = target[key]
    if (isPlainObject(targetValue) && isPlainObject(sourceValue)) {
      deepMergeOpenApiObject(targetValue, sourceValue)
      continue
    }

    target[key as keyof T] = sourceValue as T[keyof T]
  }

  return target
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function omitUndefined<T extends Record<string, unknown>>(object: T): T {
  return Object.fromEntries(Object.entries(object).filter(([, value]) => value !== undefined)) as T
}
