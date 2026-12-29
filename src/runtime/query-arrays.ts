import { createJsonSchemaContext, toJsonSchema, type JsonSchema } from './validator'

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
    const input = toJsonSchema(schema, context, { mode: 'input' })
    const schemas = context.components?.schemas ?? {}
    const root = resolveField(input, schemas)
    // Only unconditional properties are safe. Another union branch can
    // accept the same key as a scalar through its catch-all validator.
    if (!root?.properties || typeof root.properties !== 'object') return []
    const required = Array.isArray(root.required) ? root.required : []
    return Object.entries(root.properties).flatMap(([name, field]) =>
      resolveField(field, schemas)?.type === 'array'
        ? [{ name, required: required.includes(name) }]
        : [],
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
