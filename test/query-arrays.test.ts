import { expect, it } from 'vitest'
import { z } from 'zod'
import { normalizeQueryArrays, prepareQueryArrays } from '../src/runtime/query-arrays'
import { toJsonSchema } from '../src/runtime/validator'

it('lets validators enforce array length and preserves optional defaults and unions', () => {
  const schema = z.object({
    ids: z.array(z.string()).min(1),
    optional: z.array(z.string()).default(['all']),
    either: z.union([z.string(), z.array(z.string())]),
  })
  const fields = prepareQueryArrays(schema)
  const input = { ids: '', either: 'x' }
  expect(schema.parse(normalizeQueryArrays(input, fields))).toEqual({
    ids: [''],
    optional: ['all'],
    either: 'x',
  })
  expect(input.ids).toBe('')
  expect(schema.safeParse(normalizeQueryArrays({ either: 'x' }, fields)).success).toBe(false)
})

it('leaves fields inferred from just one query union alternative alone', () => {
  const schema = z.union([
    z.object({ kind: z.literal('tags'), tag: z.array(z.string()) }),
    z.object({ kind: z.literal('other') }).catchall(z.string()),
  ])
  const input = { kind: 'other', tag: 'red' }
  expect(schema.parse(normalizeQueryArrays(input, prepareQueryArrays(schema)))).toEqual(input)
})

it('resolves reused named array fields on named query objects', () => {
  const tags = z.array(z.string()).meta({ id: 'Tags' })
  const query = z.object({ tag: tags, filter: tags }).meta({ id: 'Search' })
  expect(normalizeQueryArrays({ tag: 'red' }, prepareQueryArrays(query))).toEqual({
    tag: ['red'],
    filter: [],
  })
})

it('normalizes array queries from every unconditional intersection branch', () => {
  const tags = z.object({ tag: z.array(z.string()) }).meta({ id: 'TagQuery' })
  const query = z.intersection(
    tags,
    z.object({ tag: z.array(z.string()).optional(), filter: z.array(z.string()).optional() }),
  )
  const fields = prepareQueryArrays(query)
  expect(query.parse(normalizeQueryArrays({ tag: 'red', filter: 'x' }, fields))).toEqual({
    tag: ['red'],
    filter: ['x'],
  })
  expect(query.parse(normalizeQueryArrays({}, fields))).toEqual({ tag: [] })
})

it('leaves conflicting definitions in intersections to the validator', () => {
  const query = z.intersection(
    z.object({ tag: z.string() }),
    z.object({ tag: z.array(z.string()) }),
  )
  expect(prepareQueryArrays(query)).toEqual([])
})

it.each(['object', 'intersection'])(
  'preserves Zod query preprocessing and catch inputs in an %s',
  (kind) => {
    const list = z.array(z.string()).meta({ id: 'QueryList' })
    const fields = z.object({
      tags: z.preprocess((value) => (typeof value === 'string' ? value.split(',') : value), list),
      missing: z.preprocess((value) => value ?? ['all'], z.array(z.string())),
      fallback: z.array(z.string()).catch(['all']),
      optional: list.catch(['other']).optional(),
      plain: list,
      size: z.array(z.string()).transform((values) => values.length),
    })
    const schema = kind === 'object' ? fields : z.intersection(z.object({}), fields)
    const arrays = prepareQueryArrays(schema)
    const input = { tags: 'red,blue', plain: 'red', size: 'blue' }
    expect(schema.parse(normalizeQueryArrays(input, arrays))).toEqual({
      tags: ['red', 'blue'],
      missing: ['all'],
      fallback: ['all'],
      plain: ['red'],
      size: 1,
    })
    expect(
      schema.parse(normalizeQueryArrays({ ...input, optional: 'red', fallback: 'blue' }, arrays)),
    ).toMatchObject({
      optional: ['other'],
      fallback: ['all'],
    })
  },
)

it('keeps the public input schema intact when inspecting query arrays', () => {
  const query = z.object({
    tags: z.preprocess((value) => value, z.array(z.string())),
    fallback: z.array(z.string()).catch(['all']),
  })
  expect(prepareQueryArrays(query)).toEqual([])
  expect(toJsonSchema(query, {}, { mode: 'input' })).toMatchObject({
    properties: { tags: { type: 'array' }, fallback: { type: 'array' } },
  })
})
