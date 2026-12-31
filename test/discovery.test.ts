import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'
import {
  analyzeEndpointContractSource,
  assertEndpointModuleEvaluated,
  createRouteLoader,
  hasEndpointDefinition,
  resolveEndpointCarrierSource,
} from '../src/discovery'

describe('canonical route source discovery on Nitro 2', () => {
  it('skips ordinary Nitro routes and legacy NE authoring calls', async () => {
    expect(
      analyzeEndpointContractSource(`export default defineEventHandler(() => ({ ok: true }))`),
    ).toEqual({ kind: 'none' })
    expect(
      analyzeEndpointContractSource(
        `export default defineEndpointContract({ handler: () => ({ ok: true }) })`,
      ),
    ).toEqual({ kind: 'none' })
    await expect(
      resolveEndpointCarrierSource(
        `export default defineEndpointHandler(endpoint, () => ({ ok: true }))`,
      ),
    ).resolves.toEqual({ kind: 'skip' })
  })

  it('detects single and multi-method canonical definitions', async () => {
    const single = `
      import { User } from '../contracts/user'
      export default defineEndpoint({
        responses: { 200: User },
        handler: () => ({ id: 1 }),
      })
    `
    const multi = `
      export default defineEndpoint({
        get: { handler: () => ({ ok: true }) },
        put: { handler: () => ({ ok: true }) },
      })
    `

    expect(analyzeEndpointContractSource(single)).toEqual({ kind: 'co-located' })
    expect(analyzeEndpointContractSource(multi)).toEqual({ kind: 'co-located' })
    await expect(resolveEndpointCarrierSource(single)).resolves.toEqual({
      kind: 'route-module',
    })
  })

  it('allows comments between the canonical identifier and call', () => {
    expect(hasEndpointDefinition(`defineEndpoint /* contract */ ({})`)).toBe(true)
  })

  it('ignores comments, strings, templates, member calls, aliases and declarations', () => {
    expect(hasEndpointDefinition(`// defineEndpoint({})\ndefineEventHandler(() => ({}))`)).toBe(
      false,
    )
    expect(hasEndpointDefinition(`const text = 'defineEndpoint({})'`)).toBe(false)
    expect(hasEndpointDefinition('const text = `defineEndpoint({})`')).toBe(false)
    expect(hasEndpointDefinition(`factory.defineEndpoint({})`)).toBe(false)
    expect(hasEndpointDefinition(`defineRouteHandlerAlias({})`)).toBe(false)
    expect(
      hasEndpointDefinition(`export function defineEndpoint(definition) { return definition }`),
    ).toBe(false)
  })
})

describe('canonical route module evaluation', () => {
  it('ignores evaluation failures for ordinary Nitro routes', () => {
    expect(() =>
      assertEndpointModuleEvaluated(
        `export default defineEventHandler(() => ({ ok: true }))`,
        '/server/api/plain.get.ts',
        new Error('route import failed'),
      ),
    ).not.toThrow()
  })

  it('fails closed when a canonical route cannot be evaluated', () => {
    const evaluationError = new Error('route import failed')
    expect(() =>
      assertEndpointModuleEvaluated(
        `export default defineEndpoint({ handler: () => ({ ok: true }) })`,
        '/server/api/items.get.ts',
        evaluationError,
      ),
    ).toThrow(/Nitro 2 has no route-contract provider/)
  })

  it('fails closed when the evaluated export has no metadata', () => {
    expect(() =>
      assertEndpointModuleEvaluated(
        `export default defineEndpoint({ handler: () => ({ ok: true }) })`,
        '/server/api/items.get.ts',
      ),
    ).toThrow(/did not expose route contract metadata/)
  })
})

it.each([
  { dev: false, _prepare: false, expected: 1 },
  { dev: true, _prepare: false, expected: 2 },
  { dev: false, _prepare: true, expected: 2 },
])(
  'shares imports only in production (dev=$dev, prepare=$_prepare)',
  async ({ dev, _prepare, expected }) => {
    const rootDir = await mkdtemp(join(tmpdir(), 'ne-discovery-'))
    onTestFinished(() => rm(rootDir, { recursive: true, force: true }))
    const shared = join(rootDir, 'shared.ts')
    const source = "export { version } from '#shared'"
    const one = join(rootDir, 'one.get.ts')
    const two = join(rootDir, 'two.get.ts')
    await writeFile(one, source)
    await writeFile(two, source)

    const options = { rootDir, alias: { '#shared': shared }, dev, _prepare }
    const load = createRouteLoader(options)
    await writeFile(shared, 'export const version = 1')
    expect(await load(one, source)).toMatchObject({ version: 1 })
    await writeFile(shared, 'export const version = 2')
    expect(await load(two, source)).toMatchObject({ version: expected })
    expect(await createRouteLoader(options)(one, source)).toMatchObject({ version: 2 })
  },
)

it.each(["import('./optional')", "import('./nested')", 'read()'])(
  'retries a failed %s in the next route even when the error was caught',
  async (attempt) => {
    const rootDir = await mkdtemp(join(tmpdir(), 'ne-discovery-'))
    onTestFinished(() => rm(rootDir, { recursive: true, force: true }))
    await writeFile(
      join(rootDir, 'optional.ts'),
      "throw new Error('unavailable'); export const name = 'optional'",
    )
    await writeFile(join(rootDir, 'nested.ts'), "import './optional'; export const name = 'nested'")
    await writeFile(join(rootDir, 'shared.ts'), "export const read = () => import('./optional')")
    const load = createRouteLoader({ rootDir, alias: {}, dev: false, _prepare: false })
    for (const route of ['one', 'two', 'three']) {
      const source = `
        import { read } from './shared'
        export let name = '${route}'
        try { name = (await ${attempt}).name } catch {}
      `
      expect(await load(join(rootDir, route + '.get.ts'), source)).toMatchObject({ name: route })
    }
    await expect(load(join(rootDir, 'strict.get.ts'), "import './optional'")).rejects.toThrow(
      'unavailable',
    )
  },
)

it('does not reuse the completed side of a failed circular import', async () => {
  const rootDir = await mkdtemp(join(tmpdir(), 'ne-discovery-'))
  onTestFinished(() => rm(rootDir, { recursive: true, force: true }))
  await writeFile(join(rootDir, 'optional.ts'), "import './shared'; throw new Error('unavailable')")
  await writeFile(join(rootDir, 'shared.ts'), "import './optional'; export const name = 'shared'")
  const load = createRouteLoader({ rootDir, alias: {}, dev: false, _prepare: false })

  const first = "try { await import('./optional') } catch {} export const name = 'fallback'"
  expect(await load(join(rootDir, 'one.get.ts'), first)).toMatchObject({ name: 'fallback' })
  await expect(
    load(join(rootDir, 'two.get.ts'), "export { name } from './shared'"),
  ).rejects.toThrow('unavailable')
})
