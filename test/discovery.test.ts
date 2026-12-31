import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'
import {
  analyzeEndpointContractSource,
  assertEndpointModuleEvaluated,
  createContractModuleLoaders,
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

describe('route discovery module cache', () => {
  async function fixture() {
    const rootDir = await mkdtemp(join(tmpdir(), 'ne-discovery-'))
    onTestFinished(() => rm(rootDir, { recursive: true, force: true }))
    const shared = join(rootDir, 'shared.ts')
    const edit = (version: number) =>
      writeFile(shared, `export const schema = { version: ${version} }`)
    await edit(1)
    const source = "import { schema } from '#shared'; export default schema"
    const routes = ['one.get.ts', 'two.get.ts'].map((file) => join(rootDir, file))
    await Promise.all(routes.map((path) => writeFile(path, source)))

    function scan(dev = false, _prepare = false) {
      const loaders = createContractModuleLoaders(
        { rootDir, alias: { '#shared': shared }, dev, _prepare },
        () => () => {},
      )
      return async (path: string) => {
        const { module, error } = await loaders.loadModule(path, source)
        if (error) throw error
        return (module as { default: unknown }).default
      }
    }
    return { edit, routes, scan }
  }

  it('evaluates shared imports once per production pass and picks up edits on the next build', async () => {
    const { edit, routes, scan } = await fixture()
    const load = scan()
    const first = await load(routes[0])
    expect(first).toEqual({ version: 1 })
    expect(await load(routes[1])).toBe(first)
    await edit(2)
    expect(await scan()(routes[0])).toEqual({ version: 2 })
  })

  it.each([
    { dev: true, _prepare: false },
    { dev: false, _prepare: true },
  ])('reloads shared imports with dev=$dev and prepare=$_prepare', async ({ dev, _prepare }) => {
    const { edit, routes, scan } = await fixture()
    const load = scan(dev, _prepare)
    expect(await load(routes[0])).toEqual({ version: 1 })
    await edit(2)
    expect(await load(routes[0])).toEqual({ version: 2 })
  })
})
