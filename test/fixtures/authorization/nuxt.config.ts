import { createResolver } from '@nuxt/kit'
import NuxtEndpoints from '../../../src/module'

const resolver = createResolver(import.meta.url)

const checkMissing = process.env.NUXT_ENDPOINTS_TEST_UNDECLARED === '1'

export default defineNuxtConfig({
  ...(checkMissing ? { buildDir: '.nuxt/undeclared' } : {}),
  modules: [NuxtEndpoints],
  endpoints: {
    contractExport: {
      enabled: true,
      outputDir: '.nuxt/contract',
      packageName: '@fixture/resources',
      include: [
        { path: '/api/resources', method: 'post' },
        { path: '/api/tags', method: 'get' },
      ],
    },
    authorization: { requireDeclaration: true },
    openApi: { enabled: true, authorizationExtension: true },
  },
  compatibilityDate: '2024-08-24',
  nitro: {
    handlers: checkMissing
      ? [
          { route: '/undeclared', method: 'get', handler: resolver.resolve('undeclared.js') },
          { route: '/undeclared', method: 'patch', handler: resolver.resolve('undeclared.js') },
        ]
      : [],
  },
})
