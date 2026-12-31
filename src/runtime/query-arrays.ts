import { createJsonSchemaContext, toJsonSchema, type JsonSchema } from './validator'
import { isZodV4SchemaLike, zodV4ToOpenApiSchema } from './validators/zod'

function resolveField(value: unknown, schemas: Record<string, JsonSchema>) {
  const prefix = '#/components/schemas/'
  const seen = new Set<string>()
  while (value && typeof value === 'object') {
    if (!('$ref' in value)) return value as Exclude<JsonSchema, boolean>
    const ref = value.$ref
    if (typeof ref !== 'string' || !ref.startsWith(prefix) || seen.has(ref)) return
    seen.add(ref)
    const name = ref.slice(prefix.length).replaceAll('~1', '/').replaceAll('~0', '~')
    if (!Object.hasOwn(schemas, name)) return
    value = schemas[name]
  }
}

// A repeated query key is a string for one value and absent for zero.
// Inspect the input contract once per handler. Leave ambiguous shapes alone.
export function prepareQueryArrays(schema: unknown) {
  if (!schema) return []
  try {
    const context = createJsonSchemaContext()
    const input = isZodV4SchemaLike(schema)
      ? zodV4ToOpenApiSchema(schema, context, 'query')
      : toJsonSchema(schema, context, { mode: 'input' })
    const schemas = context.components?.schemas ?? {}
    const seen = new Set<object>()
    const required = new Set<string>()
    const arrays = new Map<string, boolean>()

    // allOf branches apply together. Never infer a field from only one
    // alternative of an anyOf or oneOf union.
    function collect(value: unknown) {
      const branch = resolveField(value, schemas)
      if (!branch || seen.has(branch)) return
      seen.add(branch)
      if (Array.isArray(branch.required)) {
        for (const key of branch.required) required.add(key)
      }
      for (const [name, field] of Object.entries(branch.properties ?? {})) {
        if (arrays.get(name) !== false)
          arrays.set(name, resolveField(field, schemas)?.type === 'array')
      }
      if (Array.isArray(branch.allOf)) branch.allOf.forEach(collect)
    }

    collect(input)
    return [...arrays].flatMap(([name, isArray]) =>
      isArray ? [{ name, required: required.has(name) }] : [],
    )
  } catch {
    // Runtime validators need not support JSON Schema conversion.
    return []
  }
}

export function normalizeQueryArrays(
  input: unknown,
  fields: ReturnType<typeof prepareQueryArrays>,
) {
  if (!fields.length || !input || typeof input !== 'object') return input
  const query = Object.assign(Object.create(null) as Record<string, unknown>, input)
  for (const { name, required } of fields) {
    if (!Object.hasOwn(query, name)) {
      if (required) query[name] = []
    } else if (typeof query[name] === 'string') {
      query[name] = [query[name]]
    }
  }
  return query
}
