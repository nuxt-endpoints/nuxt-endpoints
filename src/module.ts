import { generateWirePackage, type WireSource, type ContractExportOptions } from './codegen/wire'
import { validateServerRouteConfig, type ServerRouteConfig } from './runtime/server-route-config'
import { streamMetadata } from './runtime/sse-server'
import { createHash } from 'node:crypto'
import fsp from 'node:fs/promises'
import { dirname, isAbsolute, join, resolve as resolvePath } from 'node:path'
import {
  addImports,
  addServerHandler,
  addServerImports,
  addServerPlugin,
  addServerTemplate,
  addTemplate,
  addTypeTemplate,
  createResolver,
  defineNuxtModule,
  findPath,
  getNuxtVersion,
  useLogger,
} from '@nuxt/kit'
import type { Nuxt, NuxtModule } from '@nuxt/schema'
import { createJiti } from 'jiti'
import { camelCase } from 'scule'
import {
  generateEndpointClient,
  generateEndpointFormRoutes,
  generateEndpointHandlerManifest,
  generateEndpointTypes,
  toImportPath,
} from './codegen'
import type { EndpointRouteHandler } from './codegen'
import { assertEndpointModuleEvaluated, resolveEndpointCarrierSource } from './discovery'
import type { ContractModuleLoaders } from './discovery'
import { collectNitroRouteHandlers } from './nitro-route-handlers'
import type { NitroRouteHandlerDescriptor, NitroRouteHandlerSource } from './nitro-route-handlers'
import { idempotencyMetadataWithoutRuntimeMessage } from './runtime/endpoint'
import { defineEndpointMiddleware } from './runtime/endpoint-middleware'
import { defineEndpoint } from './runtime/route-handler'
import { definePolicy, allow, deny, normalizeEndpointAuthorization } from './runtime/authorization'
import { idempotencyRuntimeOptionKeys } from './runtime/idempotency'
import { isMediaResponseContract } from './runtime/response'
import { findFormBodyMember } from './runtime/body-media-type'
import { formFieldAttributes } from './runtime/form-schema'
import type { EndpointFormRouteMetadata, NativeServerRoute } from './codegen/types'
import type { DefinedEndpoint, EndpointIdempotencyRuntimeMarker } from './runtime/endpoint'
import type {
  EndpointDefinition,
  EndpointIdempotencyMetadata,
  ResponseContract,
} from './runtime/contract'
import { inspectValidatorInputObject, inspectValidatorOutputObject } from './runtime/validator'
import { cursorPaginationRouteMetadata } from './runtime/pagination'
import type { EndpointPaginationRouteMetadata } from './runtime/pagination'
import { isReservedEndpointName, isValidEndpointName } from './runtime/endpoint-name'
import { normalizeEndpointIdempotencyMetadata } from './runtime/idempotency-contract'

export type EndpointsModuleOptions = {
  contractExport?: ContractExportOptions
  openApi?: boolean | EndpointsOpenApiModuleOptions
  client?: EndpointsClientModuleOptions
  runtime?: EndpointsRuntimeModuleOptions
  serverRouteConfig?: EndpointsServerRouteConfigModuleOptions
  authorization?: EndpointsAuthorizationModuleOptions
}

export type EndpointsAuthorizationModuleOptions = {
  requireDeclaration?: boolean
}

export type EndpointsRuntimeModuleOptions = {
  /**
   * Path to the application-wide endpoint runtime module, resolved from the
   * project root. Defaults to `server/endpoints/runtime`.
   */
  path?: string
}

export type EndpointsServerRouteConfigModuleOptions = {
  /**
   * Path to the application response contract, resolved from the project
   * root. Defaults to `server/routes.config`.
   */
  path?: string
}

const idempotencyPolicyExtensions = ['.ts', '.mts', '.js', '.mjs']

// Helpers that discovery-evaluated route modules may use through Nuxt
// auto-imports. Each needs a matching global shim while jiti evaluates those
// modules, where Nuxt auto-imports do not exist.
const discoveryEvaluatedServerHelpers = [
  { name: 'defineEndpoint', value: defineEndpoint },
  { name: 'definePolicy', value: definePolicy },
  { name: 'allow', value: allow },
  { name: 'deny', value: deny },
  { name: 'defineEndpointMiddleware', value: defineEndpointMiddleware },
] as const

export type EndpointsOpenApiModuleOptions = {
  enabled?: boolean
  path?: string
  title?: string
  version?: string
  authorizationExtension?: boolean
}

export type EndpointsClientModuleOptions = {
  raw?: boolean
  /** Extend the Nuxt 4.6+ auto-imports when routeTypedFetch is enabled. */
  nativeFetch?: boolean
}

type ResolvedEndpointsModuleOptions = {
  dev: boolean
  openApi: {
    enabled: boolean
    path: string
    title: string
    version: string
    authorizationExtension?: boolean
  }
  client: {
    raw: boolean
  }
}

// The definition fields a discovery-evaluated module's carrier exposes.
// Derived (rather than hand-declared) so a shape change to `EndpointDefinition`
// surfaces here as a compile error instead of silently going unread.
type EndpointCarrierDefinition = Pick<
  EndpointDefinition,
  | 'name'
  | 'idempotency'
  | 'headers'
  | 'body'
  | 'query'
  | 'responses'
  | 'form'
  | 'pagination'
  | 'authorization'
>

// `__idempotency_runtime_marker__` stays optional here: hand-written endpoint exports
// (rejected by `parseIdempotencyRuntimeMarker` below) may omit it entirely.
type EndpointExport = Partial<
  Pick<DefinedEndpoint<EndpointDefinition>, '__idempotency_runtime_marker__'>
> & {
  definition?: EndpointCarrierDefinition
}

type EndpointCarrier = {
  __endpoint_contract__?: EndpointExport
  // Private Nitro 2 compatibility carrier for the canonical multi-method
  // route form, keyed by declared HTTP method.
  __endpoint_contracts__?: Record<string, EndpointExport>
}

type EndpointRouteModule = {
  default?: EndpointCarrier
}

// Detection result for one declared method (a single-method route, or one
// member of a multi-method `defineEndpoint()` definition).
type EndpointMethodDetection = {
  authorizationDeclared?: true
  name?: string
  idempotency?: EndpointIdempotencyMetadata
  /** Runtime options (storage/scope/authorization) the endpoint itself did not provide. */
  idempotencyRuntimeGaps?: readonly string[]
  /** Set when any declared status is a media response, so it is never parsed. */
  mediaResponse?: true
  sse?: { names: readonly string[]; maxEventBytes: number }
  /** Set when the route declares `form`, with its field attributes resolved. */
  form?: EndpointFormRouteMetadata
  pagination?: EndpointPaginationRouteMetadata
}

// A single-endpoint route's detection stays exactly the shape it always was
// (EndpointMethodDetection, spread at the top level); a method-group route's
// detection instead carries one EndpointMethodDetection per declared method,
// keyed by that method. composeHandlers tells the two apart by checking for
// a `methods` property.
type EndpointDetection =
  | EndpointMethodDetection
  | { methods: Record<string, EndpointMethodDetection> }

type NitroWithEndpointHandlers = NitroRouteHandlerSource & {
  options: {
    scanDirs: string[]
    routeRules?: Record<string, { proxy?: unknown; redirect?: unknown }>
    dev?: boolean
    experimental?: { openAPI?: boolean }
    openAPI?: { route?: string; production?: false | 'runtime' | 'prerender' }
  }
  hooks: {
    hook: (name: 'types:extend', listener: () => void | Promise<void>) => void
  }
}

type EndpointsNuxtHook = {
  (name: 'nitro:init', listener: (nitro: NitroWithEndpointHandlers) => void | Promise<void>): void
  (name: 'nitro:config', listener: (config: { alias?: Record<string, string> }) => void): void
}

const moduleName = 'endpoints'

type NuxtEndpointsModule = NuxtModule<EndpointsModuleOptions, EndpointsModuleOptions, false>

const nuxtEndpointsModule: NuxtEndpointsModule = defineNuxtModule<EndpointsModuleOptions>({
  meta: {
    name: `nuxt-${moduleName}`,
    configKey: camelCase(moduleName),
    compatibility: {
      nuxt: '^4.4.2',
    },
  },
  // All defaulting is centralized in `resolveModuleOptions` so there is a single
  // source of truth; a `defaults` block here would duplicate those values and
  // pre-fill `options.openApi`, making the `options.openApi === undefined`
  // branch below unreachable.
  async setup(options, nuxt) {
    const resolver = createResolver(import.meta.url)
    const resolve = (...paths: string[]) => resolver.resolve(...paths)
    const typeFile = resolve(nuxt.options.buildDir, `types/${moduleName}.d.ts`)
    const runtimeFile = resolve(nuxt.options.buildDir, `${moduleName}.ts`)
    const resolvedOptions = resolveModuleOptions(options, nuxt.options.dev)
    const logger = useLogger('nuxt-endpoints')
    const requireAuthorizationDeclaration = options.authorization?.requireDeclaration === true
    if (requireAuthorizationDeclaration) {
      const routeHandler = JSON.stringify(toImportPath(resolve('./runtime/route-handler')))
      addTypeTemplate(
        {
          filename: 'types/endpoints-authorization.d.ts',
          getContents: () =>
            `import ${routeHandler}\ndeclare module ${routeHandler} {\n  interface EndpointAuthorizationConfig { requireDeclaration: true }\n}\n`,
        },
        { nitro: true, nuxt: true },
      )
    }
    // Nuxt resolves this for the app, including workspace and layer configuration.
    const nitro3 = '_nitroMajor' in nuxt.options && nuxt.options._nitroMajor === 3
    const [major, minor] = getNuxtVersion(nuxt).split('.').map(Number)
    const nativeFetch =
      options.client?.nativeFetch === true &&
      major === 4 &&
      minor >= 6 &&
      'routeTypedFetch' in nuxt.options.experimental &&
      nuxt.options.experimental.routeTypedFetch === true
    if (options.client?.nativeFetch && !nativeFetch) {
      logger.warn(
        'client.nativeFetch requires Nuxt 4.6+ with experimental.routeTypedFetch enabled.',
      )
    }
    const coladaModule = resolve('./runtime/colada')
    let coladaAlias = coladaModule
    if (nativeFetch) {
      // A separate declaration at the build root gives both generated import
      // files a relative module specifier for the same native fetch types.
      const nativeFetchTypes = addTypeTemplate({
        filename: 'endpoints-native-fetch.d.ts',
        getContents: () => "export { $fetch, useFetch } from './types/endpoints'\n",
      })
      coladaAlias = addTemplate({
        filename: 'endpoints-colada.ts',
        write: true,
        getContents: () =>
          `export * from ${JSON.stringify(toImportPath(coladaModule))}\nexport { __endpointQueryOptions as queryOptions, __endpointMutationOptions as mutationOptions, __endpointInfiniteQueryOptions as infiniteQueryOptions } from './endpoints'\n`,
      }).dst
      nuxt.hook('imports:sources', (presets) => {
        for (const preset of presets) {
          if (!('from' in preset && 'imports' in preset)) continue
          if (preset.from !== '#build/fetch' && preset.from !== '#app/composables/fetch') continue
          preset.imports = preset.imports.map((entry) => {
            const name = preset.from === '#build/fetch' ? '$fetch' : 'useFetch'
            if (entry === name) return { name, typeFrom: nativeFetchTypes.dst }
            if (typeof entry === 'object' && 'name' in entry && entry.name === name) {
              return { ...entry, typeFrom: nativeFetchTypes.dst }
            }
            return entry
          })
        }
      })
    }
    let forwardingRules: string[] = []
    let routePatterns: { route: string; method?: string }[] = []
    const serverModule = JSON.stringify(toImportPath(resolve('./runtime/server')))
    addServerTemplate({
      filename: '#nuxt-endpoints/server',
      getContents: () => `export {getEndpointContract,invokeEndpoint} from ${serverModule}\n`,
    })
    const mcpModule = JSON.stringify(toImportPath(resolve('./runtime/mcp')))
    addServerTemplate({
      filename: '#nuxt-endpoints/mcp',
      getContents: () => `export {createEndpointTools} from ${mcpModule}\n`,
    })
    addTypeTemplate(
      {
        filename: 'types/endpoints-server.d.ts',
        getContents: () => `declare module '#nuxt-endpoints/server' {
        type Server = import(${serverModule}).EndpointServer<import('./endpoints').EndpointRouteMap>
        export const getEndpointContract: Server['getEndpointContract']
        export const invokeEndpoint: Server['invokeEndpoint']
      }
      declare module '#nuxt-endpoints/mcp' {
        export const createEndpointTools: import(${mcpModule}).CreateEndpointTools<import('./endpoints').EndpointRouteMap>
      }\n`,
      },
      { nitro: true, nuxt: true },
    )
    let endpointHandlerManifest: EndpointRouteHandler[] | undefined
    // An explicit module option resolves immediately; the convention lookup is
    // deferred to `nitro:init` so it can walk Nitro's own resolved scanDirs
    // (project server dir, layer server dirs, custom scanDirs) instead of
    // re-deriving that list here.
    let runtimePath = options.runtime?.path
      ? await resolveExplicitConventionPath(nuxt, options.runtime.path, 'endpoints.runtime.path')
      : undefined
    let runtimePathResolved = options.runtime?.path !== undefined
    let serverRouteConfigPath = options.serverRouteConfig?.path
      ? await resolveExplicitConventionPath(
          nuxt,
          options.serverRouteConfig.path,
          'endpoints.serverRouteConfig.path',
        )
      : undefined
    let serverRouteConfigPathResolved = options.serverRouteConfig?.path !== undefined

    const jiti = createJiti(nuxt.options.rootDir, {
      alias: nuxt.options.alias,
      moduleCache: false,
    })
    const loaders: ContractModuleLoaders = {
      loadModule: async (path) => {
        const restoreGlobals = installEndpointServerImportGlobals()
        try {
          return { module: await jiti.import<EndpointRouteModule>(path) }
        } catch (error) {
          return { error }
        } finally {
          restoreGlobals()
        }
      },
    }

    addServerTemplate({
      filename: `#nuxt-${moduleName}/options`,
      getContents: () => `export default ${JSON.stringify(resolvedOptions, null, 2)}\n`,
    })
    addServerTemplate({
      filename: `#nuxt-${moduleName}/server-handlers`,
      getContents: () => {
        if (!endpointHandlerManifest) {
          throw new Error(
            '[nuxt-endpoints] Endpoint handler manifest was requested before Nitro route discovery completed.',
          )
        }
        return (
          generateEndpointHandlerManifest(endpointHandlerManifest) +
          `export const routes = ${JSON.stringify(routePatterns)}\n` +
          `export const forwardingRules = ${JSON.stringify(forwardingRules)}\n`
        )
      },
    })
    addServerTemplate({
      filename: `#nuxt-${moduleName}/form-routes`,
      getContents: () =>
        endpointHandlerManifest
          ? generateEndpointFormRoutes(endpointHandlerManifest)
          : 'export const formRoutes = {}\n',
    })

    addServerTemplate({
      filename: `#nuxt-${moduleName}/runtime`,
      getContents: () => {
        if (!runtimePathResolved) {
          throw new Error(
            '[nuxt-endpoints] Endpoint runtime template was requested before Nitro route discovery completed.',
          )
        }
        return runtimePath
          ? `import * as handlerModule from '${toImportPath(runtimePath)}'\nexport default handlerModule.default\n`
          : 'export default undefined\n'
      },
    })
    addServerTemplate({
      filename: `#nuxt-${moduleName}/server-route-config`,
      getContents: () => {
        if (!serverRouteConfigPathResolved) {
          throw new Error(
            '[nuxt-endpoints] Server route config template was requested before Nitro route discovery completed.',
          )
        }
        return serverRouteConfigPath
          ? `import * as configModule from '${toImportPath(serverRouteConfigPath)}'\nexport default configModule.default\n`
          : 'export default undefined\n'
      },
    })

    const hook = nuxt.hook as unknown as EndpointsNuxtHook
    // Package imports cover discovery. Nitro also needs explicit aliases when
    // bundling source files, since its output has a different package scope.
    // Scope the overrides to our server imports so other modules keep their own H3.
    hook('nitro:config', (config) => {
      config.alias ??= {}
      config.alias['#nuxt-endpoints/h3'] = nitro3 ? 'nitro/h3' : 'h3'
    })
    hook('nitro:init', (nitro) => {
      if (resolvedOptions.openApi.enabled) {
        assertOpenApiRoutesDoNotOverlap(nitro, resolvedOptions.openApi.path, (message) =>
          logger.warn(message),
        )
      }
      // Nuxt's route type generator reads one default export per method. Give
      // it declaration-only projections of the dispatcher; Nitro still runs
      // the original handler for every request.
      let projections = new Map<string, { method: string; file: string }[]>()
      let nativeServerRoutes: NativeServerRoute[] = []
      const methodDeclarations = '@nuxt-endpoints/generated-methods'
      if (nativeFetch) {
        // Nuxt emits a bare specifier for type handlers inside its build dir.
        nuxt.options.alias[methodDeclarations + '/*'] = join(
          nuxt.options.buildDir,
          methodDeclarations,
          '*',
        )
        // All server builders have registered their route providers by Nuxt ready.
        nuxt.hooks.hookOnce('ready', () => {
          const register = nuxt.hook as unknown as (
            name: 'server:routes',
            callback: (routes: NativeServerRoute[]) => void,
          ) => void
          register('server:routes', async (routes) => {
            nativeServerRoutes = []
            const typedRoutes = routes.flatMap((route) => {
              const methods =
                !route.method &&
                !route.middleware &&
                projections.get(JSON.stringify([route.route, route.handler]))
              if (!methods) {
                nativeServerRoutes.push(route)
                return [route]
              }
              return methods.map(({ method, file }) => {
                nativeServerRoutes.push({ ...route, method })
                return { ...route, method, handler: file }
              })
            })
            routes.splice(0, routes.length, ...typedRoutes)
            if (endpointHandlerManifest) await writeEndpointTypes(endpointHandlerManifest)
          })
        })
      }
      const writeEndpointTypes = (handlers: EndpointRouteHandler[]) =>
        writeGenerated(
          typeFile,
          generateEndpointTypes(resolve, handlers, {
            ...resolvedOptions,
            serverRouteConfigPath,
            nativeFetch,
            nativeServerRoutes,
          }),
        )
      const generateArtifacts = async () => {
        if (!options.runtime?.path) {
          runtimePath = await resolveConventionPath(
            nuxt.options.rootDir,
            nitro.options.scanDirs,
            'endpoints/runtime',
          )
          runtimePathResolved = true
        }
        if (!options.serverRouteConfig?.path) {
          serverRouteConfigPath = await resolveConventionPath(
            nuxt.options.rootDir,
            nitro.options.scanDirs,
            'routes.config',
          )
          serverRouteConfigPathResolved = true
        }
        const serverHandlers = collectNitroRouteHandlers(nitro)
        forwardingRules = Object.entries(nitro.options.routeRules ?? {})
          .filter(([, rule]) => rule.proxy || rule.redirect)
          .map(([pattern]) => pattern)
        routePatterns = serverHandlers.flatMap(({ route, method, middleware }) =>
          route && !middleware ? [{ route, method }] : [],
        )
        const sources: WireSource[] = []
        const handlers = await composeHandlers(
          serverHandlers,
          loaders,
          runtimePath !== undefined,
          requireAuthorizationDeclaration,
          options.contractExport?.enabled ? sources : undefined,
        )
        const exportOptions = options.contractExport
        if (exportOptions?.enabled) {
          let config: ServerRouteConfig | undefined
          if (serverRouteConfigPath) {
            const result = await loaders.loadModule(serverRouteConfigPath)
            if (result.error) throw result.error
            const candidate = (result.module as { default?: unknown })?.default
            validateServerRouteConfig(candidate)
            config = candidate
          }
          const files = generateWirePackage(exportOptions, sources, config)
          const dir = resolvePath(nuxt.options.rootDir, exportOptions.outputDir)
          const existing: string[] = await fsp
            .readdir(dir)
            .catch((error: NodeJS.ErrnoException) => {
              if (error.code === 'ENOENT') return []
              throw error
            })
          if (existing.length && !existing.includes('.nuxt-endpoints-generated'))
            throw new TypeError('Use an empty, dedicated outputDir for contractExport')
          await writeGenerated(join(dir, '.nuxt-endpoints-generated'), '1\n')
          for (const [file, contents] of Object.entries(files))
            await writeGenerated(join(dir, file), contents)
        }
        if (nativeFetch) {
          const nextProjections = new Map<string, { method: string; file: string }[]>()
          for (const { route, handler, method, methodGroup } of handlers) {
            if (!methodGroup) continue
            const key = JSON.stringify([route, handler])
            const id = createHash('sha256').update(key).digest('hex').slice(0, 20)
            const file = join(nuxt.options.buildDir, methodDeclarations, id + '-' + method)
            await writeGenerated(
              file + '.d.ts',
              `import type { NativeGroupHandler } from ${JSON.stringify(toImportPath(resolve('./runtime/route-handler')))}\n` +
                `declare const handler: NativeGroupHandler<typeof import(${JSON.stringify(toImportPath(handler))}).default['~routeDef'], '${method}'>\nexport default handler\n`,
            )
            const entries = nextProjections.get(key) ?? []
            entries.push({ method, file })
            nextProjections.set(key, entries)
          }
          projections = nextProjections
        }
        endpointHandlerManifest = handlers
        await writeEndpointTypes(handlers)
        await writeGenerated(
          runtimeFile,
          generateEndpointClient(resolve, handlers, {
            ...resolvedOptions,
            nativeFetch,
            otherRoutes: nativeFetch
              ? serverHandlers.flatMap(({ route, method, middleware }) =>
                  route && !middleware ? [{ path: route, method }] : [],
                )
              : undefined,
          }),
        )
      }

      // Generate after the CLI clears the build directory and before Nuxt
      // reads the server routes for its own templates.
      nuxt.hooks.hookOnce('app:templates', async () => {
        await generateArtifacts()
        if (nitro3 && nuxt.options.dev) nuxt.hook('app:templates', generateArtifacts)
      })
      if (!nitro3 && nuxt.options.dev) {
        // Nitro 2 can rescan routes without regenerating the app templates.
        // Register here so projections refresh before Nuxt reads the new types.
        nitro.hooks.hook('types:extend', () => {
          if (endpointHandlerManifest) return generateArtifacts()
        })
      }
    })

    nuxt.options.build.transpile.push(resolve('./runtime'))
    addServerPlugin(resolve('./runtime/server-plugin'))
    if (nitro3) {
      addServerHandler({ middleware: true, handler: resolve('./runtime/invocation-middleware') })
    }
    addServerPlugin(resolve('./runtime/form-plugin'))
    // With no route declaring `form`, the generated map is empty and this
    // middleware returns after one pathname lookup.
    addServerHandler({
      ...(nitro3 ? { route: '/**' } : {}),
      middleware: true,
      handler: resolve('./runtime/form-bridge'),
    })
    if (resolvedOptions.openApi.enabled) {
      addServerHandler({
        route: resolvedOptions.openApi.path,
        handler: resolve('./runtime/openapi-handler'),
      })
    }

    addServerImports([
      ...discoveryEvaluatedServerHelpers.map(({ name }) => ({ from: resolve('./runtime'), name })),
      // defineEndpointRuntime needs no jiti shim: the runtime file
      // is not a discovery-evaluated module (route or contract file), so
      // this auto-import is only ever exercised through Nitro's own bundling.
      { from: resolve('./runtime'), name: 'defineEndpointRuntime' },
    ])

    addImports([
      { from: resolve('./runtime/use-endpoint-stream'), name: 'useEndpointStream' },
      ...(nativeFetch ? [{ from: runtimeFile, name: 'buildPath' }] : []),
      { from: runtimeFile, name: '$endpoint' },
      { from: runtimeFile, name: 'useEndpoint' },
      { from: runtimeFile, name: 'useEndpointForm' },
      { from: typeFile, type: true, name: '$EndpointPathResponse' },
      { from: typeFile, type: true, name: '$EndpointPathCall' },
      { from: typeFile, type: true, name: '$EndpointPathRawResponse' },
      { from: typeFile, type: true, name: '$UseEndpoint' },
      { from: typeFile, type: true, name: '$UseEndpointForm' },
      { from: typeFile, type: true, name: '$UseEndpointPathCall' },
      { from: typeFile, type: true, name: 'EndpointPath' },
      { from: typeFile, type: true, name: 'EndpointMethod' },
    ])

    nuxt.options.alias = {
      ...nuxt.options.alias,
      '#endpoints/colada': coladaAlias,
      '#endpoints': typeFile,
    }
  },
})

export default nuxtEndpointsModule

async function composeHandlers(
  handlers: NitroRouteHandlerDescriptor[],
  loaders: ContractModuleLoaders,
  policyFileExists: boolean,
  requireAuthorizationDeclaration: boolean,
  sources?: WireSource[],
): Promise<EndpointRouteHandler[]> {
  const endpointHandlers: EndpointRouteHandler[] = []
  const missingDeclarations: string[] = []
  const endpointNames = new Map<string, string>()

  // Applies the checks a single detected method has always gone through
  // (catch-all/optional route rejection, idempotency-gap-without-policy
  // rejection and idempotency metadata extraction)
  // and pushes the resulting EndpointRouteHandler. Used once per single
  // endpoint and once per declared method of a multi-method route,
  // so every existing check keeps applying per method without being
  // reimplemented for the group case.
  function registerDetectedMethod(
    handler: NitroRouteHandlerDescriptor,
    route: string,
    method: string,
    detection: EndpointMethodDetection,
    methodGroup: boolean,
  ): void {
    const unsupportedSyntax = findUnsupportedRouteTemplateSyntax(route)
    if (unsupportedSyntax) {
      throw new Error(
        `[nuxt-endpoints] Route ${handler.handler} (${route}) declares an endpoint on a ${unsupportedSyntax} route. The generated client and OpenAPI document cannot represent it correctly yet; keep this route as a plain defineEventHandler.`,
      )
    }

    if (requireAuthorizationDeclaration && !detection.authorizationDeclared) {
      missingDeclarations.push(
        `${method.toUpperCase()} ${route} (${handler.handler}) requires an authorization declaration.`,
      )
      return
    }

    const { name, idempotency, idempotencyRuntimeGaps, mediaResponse, form, pagination } = detection
    if (detection.sse && method !== 'post' && method !== 'get')
      throw new TypeError('Typed SSE requires GET or POST')
    if (name !== undefined) {
      if (!isValidEndpointName(name)) {
        throw new Error(
          `[nuxt-endpoints] Endpoint name must be a valid JavaScript identifier. Received ${JSON.stringify(name)} for ${method.toUpperCase()} ${route}.`,
        )
      }
      if (isReservedEndpointName(name)) {
        throw new Error(
          `[nuxt-endpoints] Endpoint name \`${name}\` is reserved by $endpoint. Choose another name for ${method.toUpperCase()} ${route}.`,
        )
      }
      const previous = endpointNames.get(name)
      if (previous) {
        throw new Error(
          `[nuxt-endpoints] Duplicate endpoint name \`${name}\` on ${previous} and ${method.toUpperCase()} ${route}. Endpoint names must be unique.`,
        )
      }
      endpointNames.set(name, `${method.toUpperCase()} ${route}`)
    }
    if (idempotencyRuntimeGaps?.length && !policyFileExists) {
      throw new Error(
        `[nuxt-endpoints] Idempotent endpoint route ${handler.handler} needs ${idempotencyRuntimeGaps.join(', ')}, but no endpoint runtime file was found. Declare an application policy or route override in server/endpoints/runtime.ts.`,
      )
    }
    if (form && /[:*]/.test(route)) {
      throw new Error(
        `[nuxt-endpoints] Route ${handler.handler} (${route}) declares \`form\`, but a native <form> submission cannot fill in a path parameter. Project a route with no parameters, or carry the value in the body.`,
      )
    }
    if (form && method.toLowerCase() !== form.method) {
      throw new Error(
        `[nuxt-endpoints] Route ${handler.handler} (${route}) declares \`form.method: '${form.method}'\`, but the endpoint method is ${method.toUpperCase()}. The native form method and endpoint method must match; PUT, PATCH, and DELETE are not emulated over POST.`,
      )
    }
    if (pagination && method.toLowerCase() !== 'get') {
      throw new Error(
        `[nuxt-endpoints] Route ${handler.handler} (${route}) declares cursor pagination, but its method is ${method.toUpperCase()}. Cursor pagination is only supported on GET routes.`,
      )
    }
    const definition = detectedDefinitions.get(detection)
    if (sources && definition) sources.push({ path: route, method, definition })
    endpointHandlers.push({
      ...handler,
      route,
      method,
      ...(name !== undefined ? { name } : {}),
      ...(detection.sse ? { sse: detection.sse } : {}),
      ...(mediaResponse ? { mediaResponse: true as const } : {}),
      ...(idempotency ? { idempotency } : {}),
      ...(form ? { form } : {}),
      ...(pagination ? { pagination } : {}),
      ...(methodGroup ? { methodGroup: true as const } : {}),
    })
  }

  for (const handler of handlers) {
    if (handler.middleware || !handler.route) {
      continue
    }
    const route = handler.route

    const detection = await detectEndpoint(handler, loaders)
    if (!detection) {
      continue
    }

    if (isEndpointGroupDetection(detection)) {
      if (handler.method) {
        throw new Error(
          `[nuxt-endpoints] Route ${handler.handler} (${route}) declares a multi-method defineEndpoint() on a method-suffixed file (.${handler.method}.ts). Multi-method handlers belong on a method-suffix-free route file — their other methods would otherwise be unreachable. Move the definition to a bare route file, or keep only one root handler.`,
        )
      }
      for (const [method, memberDetection] of Object.entries(detection.methods)) {
        registerDetectedMethod(handler, route, method, memberDetection, true)
      }
      continue
    }

    if (!handler.method) {
      throw new Error(
        `[nuxt-endpoints] Route ${handler.handler} (${route}) declares a single-method defineEndpoint() but its file has no method suffix. Rename it to <name>.<method>.ts, or use the multi-method form.`,
      )
    }

    registerDetectedMethod(handler, route, handler.method, detection, false)
  }

  if (missingDeclarations.length) {
    throw new Error(
      `[nuxt-endpoints] Specify a policy or authorization: 'public' for each method.\n${missingDeclarations.sort().join('\n')}`,
    )
  }
  return endpointHandlers
}

function isEndpointGroupDetection(
  detection: EndpointDetection,
): detection is { methods: Record<string, EndpointMethodDetection> } {
  return 'methods' in detection
}

// Exported for focused unit testing of route-template rejection without a
// full Nitro route-discovery pipeline. Catch-all (`**`/`**:name`) and optional
// (`:name?`) segments cannot yet be represented in the generated client or
// OpenAPI document, so endpoints on those routes are rejected at build time.
export function findUnsupportedRouteTemplateSyntax(
  route: string,
): 'catch-all' | 'optional-parameter' | undefined {
  for (const segment of route.split('/')) {
    if (segment === '**' || segment.startsWith('**:')) {
      return 'catch-all'
    }
    if (segment.startsWith(':') && segment.endsWith('?')) {
      return 'optional-parameter'
    }
  }
  return undefined
}

// Small shared helper so every codegen builder above stays a pure
// content-in/string-out function; only this module writes to disk.
async function writeGenerated(filePath: string, content: string): Promise<void> {
  await fsp.mkdir(dirname(filePath), { recursive: true })
  await fsp.writeFile(filePath, content)
}

// A scanned user route is always an absolute path to a JS/TS file. The other
// two shapes Nitro hands over are not route sources and must not be read:
// module-registered handlers resolve to an absolute path with no extension
// (this module's own OpenAPI route among them, whose specifier sits right
// next to a real runtime file), and Nuxt's internal handlers use virtual
// specifiers such as `#internal/nuxt/island-renderer.mjs`, which carry an
// extension but no file.
const routeSourceFilePattern = /\.[cm]?[jt]sx?$/

function isScannedRouteSource(handlerPath: string): boolean {
  return isAbsolute(handlerPath) && routeSourceFilePattern.test(handlerPath)
}

async function detectEndpoint(
  handler: NitroRouteHandlerDescriptor,
  loaders: ContractModuleLoaders,
): Promise<EndpointDetection | null> {
  if (!isScannedRouteSource(handler.handler)) {
    return null
  }
  // A scanned route file that cannot be read is a real problem, so this stays
  // loud rather than treating the route as non-endpoint.
  const fileContent = await fsp.readFile(handler.handler, { encoding: 'utf-8' })
  const source = await resolveEndpointCarrierSource(fileContent)

  if (source.kind === 'skip') {
    return null
  }
  const loadResult = await loaders.loadModule(handler.handler)
  const routeModuleEndpoint = getEndpointFromRouteModule(
    loadResult.module as EndpointRouteModule | undefined,
  )
  if (routeModuleEndpoint) {
    return routeModuleEndpoint
  }

  assertEndpointModuleEvaluated(fileContent, handler.handler, loadResult.error)
  return null
}

function getEndpointFromRouteModule(
  routeModule: EndpointRouteModule | undefined,
): EndpointDetection | null {
  const defaultExport = routeModule?.default
  if (defaultExport?.__endpoint_contracts__) {
    return { methods: getEndpointMethodDetections(defaultExport.__endpoint_contracts__) }
  }
  const carrier = defaultExport?.__endpoint_contract__
  return getEndpointFromCarrier(carrier)
}

// Applies getEndpointFromCarrier() to every private compatibility member
// instead of reimplementing operation/idempotency gap logic per method.
function getEndpointMethodDetections(
  methods: Record<string, EndpointExport>,
): Record<string, EndpointMethodDetection> {
  const detections: Record<string, EndpointMethodDetection> = {}
  for (const method of Object.keys(methods)) {
    detections[method] = getEndpointFromCarrier(methods[method]) ?? {}
  }
  return detections
}

// Exported for focused unit testing of the build-time idempotency gap
// computation without needing a full Nitro route-discovery/jiti pipeline.
const detectedDefinitions = new WeakMap<EndpointMethodDetection, EndpointDefinition>()
export function getEndpointFromCarrier(
  carrier: EndpointExport | undefined,
): EndpointMethodDetection | null {
  const definition = carrier?.definition

  if (!definition) {
    return null
  }

  if (definition.name !== undefined && typeof definition.name !== 'string') {
    throw new Error(
      `[nuxt-endpoints] Endpoint name must be a string. Received ${JSON.stringify(definition.name)}.`,
    )
  }

  const authorization = normalizeEndpointAuthorization(definition.authorization)
  const mediaResponse = hasMediaResponse(definition)
  const sse = streamMetadata(definition)
  const idempotency = parseEndpointIdempotencyMetadata(definition.idempotency)
  const form = resolveFormMetadata(definition)
  const pagination = definition.pagination
    ? cursorPaginationRouteMetadata(definition.pagination)
    : undefined
  let idempotencyRuntimeGaps: readonly string[] | undefined
  if (idempotency) {
    const marker = parseIdempotencyRuntimeMarker(carrier.__idempotency_runtime_marker__)
    if (!marker) {
      throw new Error(idempotencyMetadataWithoutRuntimeMessage('on this endpoint'))
    }
    idempotencyRuntimeGaps = idempotencyRuntimeOptionKeys.filter((key) => !marker[key])
  }
  if (idempotency && definition.headers) {
    assertNoIdempotencyHeaderSchemaCollision(definition.headers, idempotency.headerName)
  }
  const detected = {
    ...(definition.name !== undefined ? { name: definition.name } : {}),
    ...(sse ? { sse } : {}),
    ...(authorization !== undefined ? { authorizationDeclared: true as const } : {}),
    ...(mediaResponse ? { mediaResponse: true as const } : {}),
    ...(idempotency ? { idempotency } : {}),
    ...(form ? { form } : {}),
    ...(pagination ? { pagination } : {}),
    ...(idempotencyRuntimeGaps?.length ? { idempotencyRuntimeGaps } : {}),
  }
  detectedDefinitions.set(detected, definition)
  return detected
}

/** Runtime/build-time counterpart of NativeFormProjectionConstraint. */
function assertNativeFormCanSatisfy(
  schema: unknown,
  slot: 'headers' | 'query',
  reason: string,
): void {
  if (schema === undefined) return
  const { inspectable, required } = inspectValidatorInputObject(schema)
  if (!inspectable) {
    throw new Error(
      `[nuxt-endpoints] ${reason}, and validate.${slot} on a route declaring \`form\` could not be inspected to prove it requires none.`,
    )
  }
  if (required.length > 0) {
    throw new Error(
      `[nuxt-endpoints] ${reason}, so validate.${slot} on a route declaring \`form\` cannot require any. Required: ${required.join(', ')}.`,
    )
  }
}

function resolveFormMetadata(
  definition: EndpointCarrierDefinition,
): EndpointFormRouteMetadata | undefined {
  const form = definition.form
  if (!form) return undefined
  if ('from' in form) {
    throw new Error(
      '[nuxt-endpoints] form.from was renamed to form.action (the native form submission URL).',
    )
  }
  if (typeof form.action !== 'string' || !form.action.startsWith('/')) {
    throw new Error(
      `[nuxt-endpoints] form.action must be an absolute page path, e.g. '/todos/new'. Received ${JSON.stringify(form.action)}.`,
    )
  }
  if (/[?#]/.test(form.action)) {
    throw new Error(
      `[nuxt-endpoints] form.action must be a page pathname without a query string or fragment. Received ${JSON.stringify(form.action)}. Declare form fields in validate.query for GET, or in the form-encoded body for POST.`,
    )
  }
  const method = form.method ?? 'post'
  if (method !== 'get' && method !== 'post') {
    throw new Error(
      `[nuxt-endpoints] form.method must be 'get' or 'post'. Received ${JSON.stringify(method)}.`,
    )
  }
  if (definition.idempotency) {
    throw new Error(
      '[nuxt-endpoints] A native <form> cannot send an Idempotency-Key header, so an idempotent route cannot declare `form`.',
    )
  }
  assertNativeFormCanSatisfy(
    definition.headers,
    'headers',
    'A native <form> cannot send request headers',
  )

  if (method === 'get') {
    if (definition.body !== undefined) {
      throw new Error(
        '[nuxt-endpoints] A GET form sends its fields in the query string, so its endpoint cannot declare `validate.body`.',
      )
    }
    if (definition.query === undefined) {
      throw new Error(
        '[nuxt-endpoints] A GET form needs `validate.query` to declare the fields the browser places in the URL.',
      )
    }
    if ('redirect' in form && form.redirect !== undefined) {
      throw new Error(
        '[nuxt-endpoints] A GET form submission is already a navigation, so it cannot declare `form.redirect`.',
      )
    }
    return {
      action: form.action,
      method,
      enctype: 'application/x-www-form-urlencoded',
      fields: formFieldAttributes(definition.query),
    }
  }

  const member = findFormBodyMember(definition.body)
  if (!member) {
    throw new Error(
      `[nuxt-endpoints] A route declaring \`form\` must accept an encoding a browser can submit. Declare an 'application/x-www-form-urlencoded' or 'multipart/form-data' member on \`validate.body\` - \`formOf()\` derives one from the JSON member.`,
    )
  }
  assertNativeFormCanSatisfy(
    definition.query,
    'query',
    'A native <form> submission reaches the endpoint with no query string',
  )
  if (form.redirect !== undefined) {
    if (typeof form.redirect !== 'string' || !form.redirect.startsWith('/')) {
      throw new Error(
        `[nuxt-endpoints] form.redirect must be an absolute application path, e.g. '/todos/{id}'. Received ${JSON.stringify(form.redirect)}.`,
      )
    }
    assertFormRedirectCanBeResolved(form.redirect, definition.responses)
  }
  return {
    action: form.action,
    method,
    ...(form.redirect ? { redirect: form.redirect } : {}),
    enctype: member.mediaType,
    fields: formFieldAttributes(member.schema),
  }
}

function assertFormRedirectCanBeResolved(
  redirect: string,
  responses: EndpointCarrierDefinition['responses'],
): void {
  const placeholders = [...redirect.matchAll(/\{([^}]+)\}/g)].map((match) => match[1]!)
  if (placeholders.length === 0) return
  const successful = Object.entries(responses ?? {}).filter(([status]) => {
    const parsed = Number(status)
    return Number.isInteger(parsed) && parsed >= 200 && parsed < 300
  }) as [string, ResponseContract][]
  if (successful.length === 0) {
    throw new Error(
      `[nuxt-endpoints] form.redirect uses response placeholder(s) ${placeholders.join(', ')}, but the route declares no successful response body.`,
    )
  }
  for (const [status, response] of successful) {
    if (isMediaResponseContract(response)) {
      throw new Error(
        `[nuxt-endpoints] form.redirect uses response placeholder(s) ${placeholders.join(', ')}, but successful response ${status} is media and has no JSON body to resolve them from.`,
      )
    }
    const schema =
      typeof response === 'object' && response !== null && 'body' in response
        ? response.body
        : response
    const { inspectable, properties } = inspectValidatorOutputObject(schema)
    if (!inspectable) {
      throw new Error(
        `[nuxt-endpoints] form.redirect uses response placeholder(s) ${placeholders.join(', ')}, but successful response ${status} could not be inspected as an object.`,
      )
    }
    const missing = placeholders.filter((name) => !(name in properties))
    if (missing.length > 0) {
      throw new Error(
        `[nuxt-endpoints] form.redirect cannot resolve ${missing.join(', ')} from successful response ${status}; declare those response body properties or use a literal redirect.`,
      )
    }
  }
}

// Nitro can serve an OpenAPI document of its own. It describes the same
// routes, but it cannot describe their contracts: `defineRouteMeta()` is a
// build-time AST macro whose argument is read as JSON literals only, so a
// schema built from Zod, Valibot, or Effect Schema can never reach it, and an
// an uncontracted route carries just a path, a method, and a `200` description.
// Two documents at two routes is legal, so it warns; two documents at one
// route is not, because whichever handler Nitro registered last silently wins.
//
// Deliberately narrow: this compares two fixed literal paths that come from two
// config keys, and is not a general route-conflict detector. Both are always
// static - neither key accepts a parameter or a wildcard - so comparing them
// after the same normalization h3 applies at registration is exact for this
// pair. Any wider claim would need Nitro's whole handler list plus its route
// matcher, and would still not be able to speak for handlers a plugin
// registers at runtime.
//
// Exported for focused unit testing without a Nitro instance.
export function assertOpenApiRoutesDoNotOverlap(
  nitro: NitroWithEndpointHandlers,
  schemaPath: string,
  warn: (message: string) => void,
): void {
  const nitroRoute = resolveNitroOpenApiRoute(nitro)
  if (!nitroRoute) {
    return
  }
  if (comparableRoutePath(nitroRoute) === comparableRoutePath(schemaPath)) {
    throw new Error(
      `[nuxt-endpoints] Nitro's built-in OpenAPI document is configured for ${nitroRoute}, the same route this module serves its own document on. Two handlers on one route leave which document is served up to registration order. Change endpoints.openApi.path or nitro.openAPI.route.`,
    )
  }
  warn(
    `Nitro's built-in OpenAPI is enabled, so two documents are served: ${nitroRoute} from Nitro and ${schemaPath} from endpoint contracts. Nitro's cannot see those contracts — defineRouteMeta() accepts JSON literals only, so a schema built from Zod, Valibot, or Effect Schema cannot reach it. Disable nitro.experimental.openAPI unless you want its Scalar or Swagger UI.`,
  )
}

// Mirrors Nitro's own condition for registering the handlers (dev, or an
// explicit production mode), so an enabled-but-unregistered document is not
// reported as a conflict.
function resolveNitroOpenApiRoute(nitro: NitroWithEndpointHandlers): string | undefined {
  const options = nitro.options
  if (!options.experimental?.openAPI) {
    return undefined
  }
  if (!options.dev && !options.openAPI?.production) {
    return undefined
  }
  return options.openAPI?.route || '/_openapi.json'
}

// h3 registers every route with its trailing slash removed, so `/schema/` and
// `/schema` are the same route to the router even though they are different
// strings in config.
function comparableRoutePath(path: string): string {
  const withLeadingSlash = normalizePath(path)
  return withLeadingSlash.length > 1 ? withLeadingSlash.replace(/\/+$/, '') : withLeadingSlash
}

// Read from the evaluated contract rather than from source text: a media
// response is plain serializable metadata, so discovery already has the real
// value here and does not have to guess at it.
function hasMediaResponse(definition: EndpointCarrierDefinition): boolean {
  return Object.values(definition.responses ?? {}).some(isMediaResponseContract)
}

// `false` marks an endpoint with hand-written (unsupported) idempotency
// metadata; anything else that doesn't match the marker shape is treated the
// same way so hand-written metadata is always rejected rather than silently
// skipping the runtime-option build check.
function parseIdempotencyRuntimeMarker(
  value: unknown,
): EndpointIdempotencyRuntimeMarker | false | undefined {
  if (value === false) {
    return false
  }
  if (
    typeof value === 'object' &&
    value !== null &&
    idempotencyRuntimeOptionKeys.every(
      (key) => key in value && typeof (value as Record<string, unknown>)[key] === 'boolean',
    )
  ) {
    return value as EndpointIdempotencyRuntimeMarker
  }
  return undefined
}

function assertNoIdempotencyHeaderSchemaCollision(headers: unknown, headerName: string): void {
  const inspection = inspectValidatorInputObject(headers)
  if (!inspection.inspectable) {
    throw new Error(
      `[nuxt-endpoints] Idempotent endpoints with a headers schema require a JSON-Schema-convertible object so the configured idempotency header can be checked for collisions.`,
    )
  }
  const duplicate = Object.keys(inspection.properties).find(
    (name) => name.toLowerCase() === headerName.toLowerCase(),
  )
  if (duplicate) {
    throw new Error(
      `[nuxt-endpoints] Endpoint declares ${headerName} twice through its headers schema and idempotency metadata (schema property: ${duplicate}).`,
    )
  }
}

function parseEndpointIdempotencyMetadata(value: unknown): EndpointIdempotencyMetadata | undefined {
  if (value === undefined) return undefined
  return normalizeEndpointIdempotencyMetadata(value)
}

function installEndpointServerImportGlobals(): () => void {
  const globalObject = globalThis as typeof globalThis & Record<string, unknown>
  const restorations = discoveryEvaluatedServerHelpers.map(({ name, value }) => {
    const previous = { exists: name in globalObject, value: globalObject[name] }
    globalObject[name] = value
    return { name, previous }
  })

  return () => {
    for (const { name, previous } of restorations) {
      restoreGlobalValue(globalObject, name, previous)
    }
  }
}

function restoreGlobalValue(
  globalObject: Record<string, unknown>,
  key: string,
  previous: { exists: boolean; value: unknown },
) {
  if (previous.exists) {
    globalObject[key] = previous.value
    return
  }
  delete globalObject[key]
}

// Exported for focused unit testing of option defaulting/normalization
// (openApi true/false/object, client/query combinations) without needing a
// full Nuxt module setup pass.
export function resolveModuleOptions(
  options: EndpointsModuleOptions,
  isDev: boolean,
): ResolvedEndpointsModuleOptions {
  const defaults: ResolvedEndpointsModuleOptions = {
    dev: isDev,
    openApi: {
      enabled: isDev,
      path: '/_endpoints/schema',
      title: 'Nuxt Endpoints API',
      version: '0.1.0',
    },
    client: {
      raw: true,
    },
  }

  if (options.client && 'query' in options.client) {
    throw new TypeError(
      'endpoints.client.query was removed with the TanStack Query adapter. Install @pinia/colada-nuxt and @pinia/nuxt; import the Pinia Colada queryOptions and mutationOptions adapters from #endpoints/colada.',
    )
  }

  const client = {
    ...defaults.client,
    ...options.client,
  }

  if (options.openApi === false) {
    return {
      dev: defaults.dev,
      client,
      openApi: {
        ...defaults.openApi,
        enabled: false,
      },
    }
  }

  if (options.openApi === true) {
    return {
      dev: defaults.dev,
      client,
      openApi: {
        ...defaults.openApi,
        enabled: true,
      },
    }
  }

  if (options.openApi === undefined) {
    return {
      ...defaults,
      client,
    }
  }

  return {
    dev: defaults.dev,
    client,
    openApi: {
      ...defaults.openApi,
      ...options.openApi,
      enabled: options.openApi.enabled ?? defaults.openApi.enabled,
      path: normalizePath(options.openApi.path ?? defaults.openApi.path),
    },
  }
}

// Exported for focused unit testing of the "explicit policy path must exist"
// rejection without a full Nuxt module setup pass.
export async function resolveExplicitConventionPath(
  nuxt: Nuxt,
  configuredPath: string,
  optionName: string,
): Promise<string> {
  const resolved = await findPath(join(nuxt.options.rootDir, configuredPath), {
    cwd: nuxt.options.rootDir,
    extensions: idempotencyPolicyExtensions,
  })
  if (!resolved) {
    throw new Error(
      `[nuxt-endpoints] ${optionName} is set to "${configuredPath}", but no matching file was found.`,
    )
  }
  return resolved
}

// Endpoint routes can come from the project server directory, extended Nuxt
// layers, and custom Nitro scanDirs. Nitro's resolved `options.scanDirs` is
// the exact directory list its route scanning uses, so walking it keeps the
// policy convention discoverable from every root that can contribute routes
// without re-deriving that list here.
// Exported for focused unit testing of the "first scanDir match wins" and
// "no policy file found" behavior without a full Nuxt module setup pass.
export async function resolveConventionPath(
  rootDir: string,
  scanDirs: readonly string[],
  relativePath: string,
): Promise<string | undefined> {
  for (const scanDir of scanDirs) {
    const resolved = await findPath(join(scanDir, relativePath), {
      cwd: rootDir,
      extensions: idempotencyPolicyExtensions,
    })
    if (resolved) {
      return resolved
    }
  }
  return undefined
}

function normalizePath(path: string): string {
  return path.startsWith('/') ? path : `/${path}`
}
