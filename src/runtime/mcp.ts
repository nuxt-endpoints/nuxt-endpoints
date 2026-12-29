import { queryRequired } from './query-schema'
import { getEndpointContract, jsonBodySchema, invokeEndpoint, assertJsonEndpoint } from './server'
import { toJsonSchema, isOptionalSchema, type JsonSchema } from './validator'
import { EndpointRouteConflict } from './platform/invocation'
import type { HttpMethod } from './contract'
import { pathParamNames } from './path-template'

type Tool = { name: string; path: string; method: string; description?: string }
type Selection<R> = {
  [P in keyof R & string]: Omit<Tool, 'path' | 'method'> & {
    path: P
    method: (keyof R[P] & HttpMethod) | Uppercase<keyof R[P] & HttpMethod>
  }
}[keyof R & string]
export type CreateEndpointTools<R> = (
  tools: readonly Selection<R>[],
) => ReturnType<typeof createEndpointTools>
type TrustedOptions = { headers?: HeadersInit; signal?: AbortSignal; idempotencyKey?: string }
type ToolCall = { name: string; arguments?: Record<string, unknown> }

// A validator can carry private default values and examples. Preserve field
// names (even a property called "default") while dropping schema annotations.
function publicSchema(schema: JsonSchema): JsonSchema {
  if (typeof schema !== 'object') return schema
  if ('$ref' in schema || '$dynamicRef' in schema || '$recursiveRef' in schema)
    throw new TypeError('MCP tools require standalone schemas without references.')
  const result: Record<string, unknown> = Object.create(null)
  for (const [keyword, value] of Object.entries(schema)) {
    if (['properties', 'patternProperties', 'dependentSchemas'].includes(keyword)) {
      if (!value || typeof value !== 'object' || Array.isArray(value))
        throw new TypeError('Invalid schema map')
      result[keyword] = Object.fromEntries(
        Object.entries(value).map(([name, field]) => [name, publicSchema(field as JsonSchema)]),
      )
    } else if (
      ['allOf', 'anyOf', 'oneOf', 'prefixItems'].includes(keyword) ||
      (keyword === 'items' && Array.isArray(value))
    ) {
      if (!Array.isArray(value)) throw new TypeError('Invalid schema alternatives')
      result[keyword] = value.map(publicSchema)
    } else if (
      [
        'items',
        'additionalProperties',
        'not',
        'if',
        'then',
        'else',
        'contains',
        'propertyNames',
        'unevaluatedProperties',
        'unevaluatedItems',
        'additionalItems',
        'contentSchema',
      ].includes(keyword)
    ) {
      result[keyword] = publicSchema(value as JsonSchema)
    } else if (
      [
        'type',
        'title',
        'description',
        'format',
        'enum',
        'const',
        'required',
        'pattern',
        'minLength',
        'maxLength',
        'minimum',
        'maximum',
        'exclusiveMinimum',
        'exclusiveMaximum',
        'multipleOf',
        'minProperties',
        'maxProperties',
        'minItems',
        'maxItems',
        'uniqueItems',
        'minContains',
        'maxContains',
        'dependentRequired',
        'contentMediaType',
        'contentEncoding',
        'readOnly',
        'writeOnly',
        'deprecated',
      ].includes(keyword)
    ) {
      result[keyword] = value
    } else if (keyword === 'dependencies') {
      throw new TypeError('Use dependentRequired or dependentSchemas in a standalone MCP schema.')
    }
  }
  return result as JsonSchema
}

function describe(tool: Tool) {
  const contract = getEndpointContract(tool.path, tool.method)
  assertJsonEndpoint(contract)
  const { definition, validate } = contract
  const properties: Record<string, unknown> = {}
  const required: string[] = []
  for (const key of ['params', 'query', 'body'] as const) {
    const validator = key === 'body' ? jsonBodySchema(validate.body) : validate[key]
    if (!validator) continue
    const schema = publicSchema(toJsonSchema(validator, {}, { mode: 'input' }))
    if (typeof schema !== 'object' || !Object.keys(schema).length) {
      throw new TypeError('Cannot export a standalone input schema for ' + tool.name + '.' + key)
    }
    properties[key] = schema
    if (
      key === 'params' ||
      (key === 'body' && !isOptionalSchema(validator)) ||
      (key === 'query' && queryRequired(schema))
    )
      required.push(key)
  }
  if (pathParamNames(tool.path).length && !validate.params)
    throw new TypeError('Tool path parameters need a validator.')
  return {
    name: tool.name,
    description: tool.description ?? definition.description ?? definition.summary,
    inputSchema: { type: 'object' as const, properties, required, additionalProperties: false },
  }
}

function failure(
  message: string,
  status?: number,
  code?: EndpointRouteConflict['code'] | 'IDEMPOTENCY_REQUEST_IN_FLIGHT' | 'IDEMPOTENCY_LEASE_LOST',
) {
  return {
    isError: true,
    content: [{ type: 'text' as const, text: message }],
    structuredContent: {
      error: message,
      ...(status === undefined ? {} : { status }),
      ...(code && { code }),
    },
  }
}

/** Bind these operations to the host's tools/list and tools/call handlers. */
export function createEndpointTools(selection: readonly Tool[]) {
  const tools = new Map<string, Tool>()
  for (const tool of selection) {
    if (!/^[A-Za-z0-9_.-]{1,128}$/.test(tool.name) || tools.has(tool.name))
      throw new TypeError('Invalid or duplicate MCP tool name: ' + tool.name)
    tools.set(tool.name, { ...tool })
  }
  return {
    listTools: () => ({ tools: Array.from(tools.values(), describe) }),
    async callTool(call: ToolCall, trusted: TrustedOptions = {}) {
      const tool = tools.get(call.name)
      if (!tool) return failure('Unknown tool')
      const args = call.arguments ?? {}
      let inputSchema: ReturnType<typeof describe>['inputSchema']
      try {
        inputSchema = describe(tool).inputSchema
      } catch {
        return failure('Tool contract unavailable')
      }
      if (
        typeof args !== 'object' ||
        Array.isArray(args) ||
        Object.keys(args).some((k) => !Object.hasOwn(inputSchema.properties, k)) ||
        inputSchema.required.some((k) => !Object.hasOwn(args, k))
      )
        return failure('Invalid tool arguments')
      try {
        const input = Object.fromEntries(Object.entries(args))
        const result = await invokeEndpoint(tool.path, tool.method, {
          params: input.params,
          query: input.query,
          body: input.body,
          headers: trusted.headers,
          idempotencyKey: trusted.idempotencyKey,
          signal: trusted.signal,
        })
        if (!result.ok) {
          // Expose only known recovery states, never server-provided text.
          if (
            result.status === 409 &&
            result.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() ===
              'application/problem+json' &&
            result.body &&
            typeof result.body === 'object' &&
            'code' in result.body
          ) {
            const { code } = result.body
            if (code === 'IDEMPOTENCY_REQUEST_IN_FLIGHT')
              return failure(
                'The request is still in progress. Wait before checking again.',
                409,
                code,
              )
            if (code === 'IDEMPOTENCY_LEASE_LOST')
              return failure(
                'The operation may have completed. Check its outcome before retrying.',
                409,
                code,
              )
          }
          return failure('Endpoint returned HTTP ' + result.status, result.status)
        }
        const structuredContent = { status: result.status, body: result.body ?? null }
        return {
          isError: false,
          structuredContent,
          content: [{ type: 'text' as const, text: JSON.stringify(structuredContent) }],
        }
      } catch (error) {
        if (error instanceof EndpointRouteConflict) {
          return failure(
            'The supplied path parameters could not be routed to this endpoint. Check the parameters before retrying.',
            undefined,
            error.code,
          )
        }
        return failure('Endpoint invocation failed')
      }
    },
  }
}
