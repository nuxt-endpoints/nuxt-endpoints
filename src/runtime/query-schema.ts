import type { JsonSchema } from './validator'

function unsupported(): never {
  throw new TypeError(
    'Query schemas must describe flat objects with scalar values or arrays of scalars.',
  )
}

function assertValue(schema: JsonSchema, arrayAllowed: boolean) {
  if (typeof schema !== 'object') unsupported()
  const types = Array.isArray(schema.type) ? schema.type : [schema.type]
  for (const type of types) {
    if (type === 'array' && arrayAllowed) assertValue(schema.items as JsonSchema, false)
    else if (
      type !== undefined &&
      !['string', 'integer', 'number', 'boolean'].includes(String(type))
    )
      unsupported()
  }
  for (const name of ['anyOf', 'oneOf', 'allOf']) {
    const variants = schema[name]
    if (Array.isArray(variants)) for (const variant of variants) assertValue(variant, arrayAllowed)
  }
  if (
    schema.properties ||
    schema.prefixItems ||
    (!schema.type &&
      !schema.anyOf &&
      !schema.oneOf &&
      !schema.allOf &&
      !schema.enum &&
      !('const' in schema))
  )
    unsupported()
  const literals = Array.isArray(schema.enum)
    ? schema.enum
    : 'const' in schema
      ? [schema.const]
      : []
  if (literals.some((v) => !['string', 'number', 'boolean'].includes(typeof v))) unsupported()
}

// Query serializers repeat scalar fields. Keep discovery and export in sync,
// and evaluate all alternatives even if an earlier one accepts an empty query.
export function queryRequired(schema: JsonSchema): boolean {
  if (typeof schema !== 'object' || (schema.type !== undefined && schema.type !== 'object'))
    unsupported()
  if (
    !schema.type &&
    !schema.properties &&
    !schema.anyOf &&
    !schema.oneOf &&
    !schema.allOf &&
    !schema.required
  )
    unsupported()
  for (const key of ['properties', 'patternProperties']) {
    const fields = schema[key]
    if (fields && typeof fields === 'object')
      for (const field of Object.values(fields)) assertValue(field as JsonSchema, true)
  }
  if (typeof schema.additionalProperties === 'object')
    assertValue(schema.additionalProperties as JsonSchema, true)
  if (schema.additionalProperties === true || schema.if || schema.not || schema.dependentSchemas)
    unsupported()
  let required =
    !!(Array.isArray(schema.required) && schema.required.length) || Number(schema.minProperties) > 0
  for (const key of ['allOf', 'oneOf', 'anyOf']) {
    const list = schema[key]
    if (!Array.isArray(list)) continue
    const empty = list.map(queryRequired).filter((value) => !value).length
    required ||=
      key === 'allOf' ? empty !== list.length : key === 'oneOf' ? empty !== 1 : empty === 0
  }
  return required
}
