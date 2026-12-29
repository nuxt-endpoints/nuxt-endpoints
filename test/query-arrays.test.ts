import { expect, it } from 'vitest'
import { z } from 'zod'
import { normalizeQueryArrays, prepareQueryArrays } from '../src/runtime/query-arrays'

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
