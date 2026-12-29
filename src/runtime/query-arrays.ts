import { inspectValidatorInputObject } from './validator'

// A repeated query key is a string for one value and absent for zero.
// Inspect the input contract once per handler. Leave ambiguous shapes alone.
export function prepareQueryArrays(schema: unknown) {
  if (!schema) return []
  try {
    const { properties, required } = inspectValidatorInputObject(schema)
    return Object.entries(properties).flatMap(([name, field]) =>
      typeof field === 'object' && field.type === 'array'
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
