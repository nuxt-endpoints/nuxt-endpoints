import { createHash } from 'node:crypto'
import { isBodyMediaTypeMap } from '../runtime/body-media-type'
import type { EndpointDefinition } from '../runtime/contract'
import { queryRequired } from '../runtime/query-schema'
import type { WireResponse } from '../runtime/external'
import {
  declaredResponseMaps,
  createDeclaredOpenApiResponse,
  frameworkResponses,
} from '../runtime/openapi'
import { isMediaResponseContract } from '../runtime/response'
import {
  resolveServerRouteResponseMaps,
  type ServerRouteConfig,
} from '../runtime/server-route-config'
import {
  createJsonSchemaContext,
  isOptionalSchema,
  toJsonSchema,
  type JsonSchema,
} from '../runtime/validator'
import { pathParamNames } from '../runtime/path-template'

export type ContractExportOptions = {
  enabled: boolean
  packageName: string
  outputDir: string
  include: readonly { path: string; method: string }[]
  version?: string
}
export type WireSource = { path: string; method: string; definition: EndpointDefinition }

// Only copy public validation keywords. In particular, defaults, descriptions,
// examples and vendor extensions may carry application-specific information.
function project(value: JsonSchema): Record<string, unknown> {
  if (
    typeof value !== 'object' ||
    value.$ref ||
    !(value.type || value.enum || 'const' in value || value.anyOf || value.oneOf)
  )
    throw new TypeError('Unsupported wire schema. Declare an explicit standalone JSON DTO.')
  const out: Record<string, unknown> = {}
  for (const [key, field] of Object.entries(value)) {
    if (
      [
        'description',
        'default',
        'examples',
        'title',
        'deprecated',
        'readOnly',
        'writeOnly',
      ].includes(key)
    )
      continue
    if (key === 'properties')
      out.properties = Object.fromEntries(
        Object.entries(field as Record<string, JsonSchema>).map(([k, v]) => [k, project(v)]),
      )
    else if (key === 'oneOf' || key === 'anyOf') out[key] = (field as JsonSchema[]).map(project)
    else if (key === 'items' || (key === 'additionalProperties' && typeof field === 'object'))
      out[key] = project(field as JsonSchema)
    else if (
      [
        'type',
        'enum',
        'const',
        'required',
        'additionalProperties',
        'format',
        'pattern',
        'minLength',
        'maxLength',
        'minimum',
        'maximum',
        'exclusiveMinimum',
        'exclusiveMaximum',
        'multipleOf',
        'minItems',
        'maxItems',
        'uniqueItems',
        'minProperties',
        'maxProperties',
      ].includes(key)
    )
      out[key] = field
    else throw new TypeError('Unsupported wire schema keyword: ' + key)
  }
  return out
}

function projectRoute({ path, method, definition: d }: WireSource, config?: ServerRouteConfig) {
  const shared = resolveServerRouteResponseMaps(config, path, method)
  if (!Object.keys(d.responses ?? {}).length)
    throw new TypeError('Declare explicit response schemas')
  if (
    d.pagination ||
    d.form ||
    (d.body && isBodyMediaTypeMap(d.body)) ||
    [d.responses, d.middlewareResponses, ...shared].some((map) =>
      Object.values(map ?? {}).some(isMediaResponseContract),
    )
  )
    throw new TypeError('Only JSON contracts without forms, pagination or streams are exportable')
  if (pathParamNames(path).length && !d.params) throw new TypeError('Declare a params schema')
  const ctx = createJsonSchemaContext()
  const input: Record<string, unknown> = {}
  for (const key of ['params', 'query', 'headers', 'body'] as const) {
    const v = d[key]
    if (!v) continue
    const schema = project(toJsonSchema(v, ctx, { mode: 'input' }))
    if (key !== 'body' && schema.type !== 'object')
      throw new TypeError('Expected object for ' + key)
    input[key] = {
      schema,
      required:
        key === 'params' ||
        (key === 'body'
          ? !isOptionalSchema(v)
          : key === 'query'
            ? queryRequired(schema as JsonSchema)
            : Array.isArray(schema.required) && schema.required.length > 0),
    }
  }
  const responses: WireResponse[] = []
  for (const map of declaredResponseMaps(d, shared)) {
    for (const [code, response] of Object.entries(map)) {
      const r = createDeclaredOpenApiResponse(response, ctx)
      const status = Number(code)
      const empty = [204, 205, 304].includes(status) || method === 'head'
      const headers = Object.fromEntries(
        Object.entries(r.headers ?? {}).map(([k, v]) => [k, project(v.schema)]),
      )
      const optionalHeaders =
        typeof response === 'object' && response && 'headers' in response
          ? Object.entries(response.headers ?? {})
              .filter(([, schema]) => isOptionalSchema(schema))
              .map(([name]) => name)
          : []
      for (const [media, v] of Object.entries(r.content))
        responses.push({
          status,
          headers,
          ...(optionalHeaders.length ? { optionalHeaders } : {}),
          ...(empty ? {} : { media, schema: project(v.schema) }),
        })
    }
  }
  for (const { status, mediaType, schema } of frameworkResponses(d))
    responses.push({
      status,
      headers: {},
      ...(method === 'head' ? {} : { media: mediaType, schema: project(schema) }),
    })
  return { path, method, name: d.name, input, responses, idempotency: d.idempotency }
}

export function generateWirePackage(
  options: ContractExportOptions,
  sources: WireSource[],
  config?: ServerRouteConfig,
) {
  if (!options.include?.length || !options.packageName || !options.outputDir)
    throw new TypeError(
      'contractExport requires packageName, outputDir and a nonempty include list',
    )
  const selected = new Set<string>()
  const routes = options.include.map(({ path, method }) => {
    const key = method.toLowerCase() + ' ' + path
    const source = sources.find((r) => r.path === path && r.method === method.toLowerCase())
    if (!source || selected.has(key))
      throw new TypeError('Unknown or duplicate contract export: ' + key)
    selected.add(key)
    try {
      return projectRoute(source, config)
    } catch (error) {
      throw new TypeError(key + ': ' + String(error))
    }
  })
  const fingerprint = createHash('sha256').update(JSON.stringify(routes)).digest('hex')
  const literal = JSON.stringify({ format: 1, fingerprint, routes })
  const manifest = {
    name: options.packageName,
    version: options.version ?? '0.0.0',
    type: 'module',
    exports: { '.': { types: './index.d.ts', import: './index.js' } },
    files: ['index.js', 'index.d.ts'],
  }
  return {
    'index.js': 'export const contract = JSON.parse(' + JSON.stringify(literal) + ')\n',
    'index.d.ts': 'export declare const contract: ' + literal + '\n',
    'package.json': JSON.stringify(manifest, null, 2) + '\n',
  }
}
