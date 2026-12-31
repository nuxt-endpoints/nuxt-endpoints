import { execFileSync, spawn } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const arguments_ = process.argv.slice(2)
if (arguments_[0] === '--') arguments_.shift()
const [tarballArgument, nuxtVersion = '4.4.2', nitroVersion] = arguments_

if (!tarballArgument) {
  throw new Error('Usage: smoke-packed-package.mjs <package.tgz> [nuxt-version] [nitro-version]')
}

const tarballPath = isAbsolute(tarballArgument)
  ? tarballArgument
  : resolve(process.cwd(), tarballArgument)
const tsc = fileURLToPath(
  new URL('./bin/tsc', import.meta.resolve('@typescript/native/package.json')),
)
const smokeRoot = await mkdtemp(join(tmpdir(), 'nuxt-endpoints-package-smoke-'))
let application
let applicationOutput = ''

try {
  await mkdir(join(smokeRoot, 'app'), { recursive: true })
  await mkdir(join(smokeRoot, 'server/api'), { recursive: true })
  await mkdir(join(smokeRoot, 'server/endpoints'), { recursive: true })

  await writeFile(join(smokeRoot, '.node-version'), `${process.versions.node}\n`)
  await writeFile(
    join(smokeRoot, 'pnpm-workspace.yaml'),
    `allowBuilds:
  'esbuild@0.27.7': true
  'esbuild@0.28.2': true
`,
  )
  await writeFile(
    join(smokeRoot, 'package.json'),
    `${JSON.stringify(
      {
        name: 'nuxt-endpoints-package-smoke',
        private: true,
        type: 'module',
        packageManager: 'pnpm@11.8.0',
        devDependencies: { ajv: '^8.21.0', 'ajv-formats': '^3.0.1' },
        dependencies: {
          nuxt: nuxtVersion,
          ...(nitroVersion ? { nitro: nitroVersion } : {}),
          'nuxt-endpoints': pathToFileURL(tarballPath).href,
          zod: '^4.4.3',
        },
      },
      null,
      2,
    )}\n`,
  )
  await writeFile(
    join(smokeRoot, 'nuxt.config.ts'),
    `export default defineNuxtConfig({
  modules: ['nuxt-endpoints'],
  ${nitroVersion ? 'nitroLegacy: false,\n  ' : ''}endpoints: { openApi: true, contractExport: {
    enabled: true, packageName: '@example/contract', outputDir: 'generated/contract',
    include: [{path:'/api/echo',method:'post'}],
  } },
})
`,
  )
  await writeFile(
    join(smokeRoot, 'app/app.vue'),
    `<script setup lang="ts">
import { fetchEchoes } from './echo'

const { direct, asyncData } = await fetchEchoes()
</script>

<template>
  <p>{{ direct }} / {{ asyncData }}</p>
</template>
`,
  )
  await writeFile(
    join(smokeRoot, 'app/echo.ts'),
    `import { createExternalEndpointClient } from 'nuxt-endpoints/client'
import { contract } from '../generated/contract/index.js'
const remote = createExternalEndpointClient({ contract, baseURL: 'https://example.org' })
async function checkExternal() {
  const result = await remote('/api/echo', { method:'post',body:{message:'hi'} })
  if(result.status === 503) { const error:'unavailable' = result.body.error; return error }
  if(result.status === 201) { const message:string = result.body.message; return message }
  // @ts-expect-error private endpoint
  remote('/api/upload', {method:'post'})
  // @ts-expect-error invalid method
  remote('/api/echo', {method:'get'})
  // @ts-expect-error invalid body
  remote('/api/echo', {method:'post',body:{message:42}})
}
void checkExternal
async function checkEvents() {
  const request = () => $endpoint('/api/events', { method:'get' })
  const stream = useEndpointStream(request, {
    initial: () => '',
    reduce: (text, message) => message.event === 'delta' ? text + message.data.text : text,
  })
  const result = await request().stream()
  if(result.status === 200) {
    for await (const message of result.events) {
      if(message.event === 'done') { const done:boolean = message.data; return done }
    }
  } else if(result.status === 503) { const err:'unavailable' = result.body.error; return err }
  return stream.data.value
}
void checkEvents
export async function fetchEchoes() {
  const request = $endpoint('/api/echo', {
    method: 'post',
    body: { message: 'direct-client' },
  })
  const { data } = await useEndpoint('/api/echo', {
    method: 'post',
    body: { message: 'async-data-client' },
  })
  const response = await request
  if (response.status !== 201 || data.value?.status !== 201) {
    throw new Error('Expected both generated clients to return status 201.')
  }
  return { direct: response.body.message, asyncData: data.value.body.message }
}
`,
  )
  await writeFile(
    join(smokeRoot, 'server/endpoints/runtime.ts'),
    `import { createMemoryIdempotencyStorage } from 'nuxt-endpoints/runtime'

const storage = createMemoryIdempotencyStorage()

export default defineEndpointRuntime({
  idempotency: {
    storage: () => storage,
    scope: 'global',
    authorization: 'public',
  },
  routes: {
    '/api/echo': {
      post: {
        idempotency: {
          fingerprint: ({ body }) => body,
          leaseTtlMs: 15_000,
          replayTtlMs: 60_000,
        },
      },
    },
  },
})
`,
  )
  await writeFile(
    join(smokeRoot, 'server/routes.config.ts'),
    `import { z } from 'zod'
import { defineServerRouteConfig } from 'nuxt-endpoints/runtime'

export default defineServerRouteConfig({
  responses: {
    503: z.object({ error: z.literal('unavailable') }),
  },
})
`,
  )
  await writeFile(
    join(smokeRoot, 'server/api/echo.post.ts'),
    `import { z } from 'zod'

export default defineEndpoint({
  validate: {
    body: z.object({ message: z.string() }),
  },
  responses: {
    201: z.object({ message: z.string() }),
  },
  idempotency: true,
  handler: (event) => {
    return event.respond(201, event.validated.body)
  },
})
`,
  )
  await writeFile(
    join(smokeRoot, 'server/api/upload.post.ts'),
    `import { z } from 'zod'

export default defineEndpoint({
  validate: {
    body: {
      'multipart/form-data': z.object({
        name: z.string(),
        file: z.file().max(5000).mime('text/plain'),
      }),
    },
  },
  responses: {
    201: z.object({ name: z.string() }),
  },
  handler: (event) => {
    return event.respond(201, { name: event.validated.body.name })
  },
})
`,
  )

  await writeFile(
    join(smokeRoot, 'server/api/events.get.ts'),
    `import {z} from 'zod'
export default defineEndpoint({
  responses:{200:{media:'text/event-stream',events:{delta:z.object({text:z.string()}),done:z.boolean()}}},
  handler(event){
    return event.stream(200,async function*(){yield {event:'done',data:true}})
  }
})
`,
  )
  await writeFile(
    join(smokeRoot, 'server/api/tools.get.ts'),
    `import { createEndpointTools } from '#nuxt-endpoints/mcp'
import { getEndpointContract } from '#nuxt-endpoints/server'

export default async function () {
  const tools = createEndpointTools([{ name: 'echo', path: '/api/echo', method: 'post' }])
  const contract = getEndpointContract('/api/echo', 'POST')
  const result = await tools.callTool({ name: 'echo', arguments: { body: { message: 'tool' } } },
    { idempotencyKey: 'packed-tool' })
  return { valid: contract.validate.body.safeParse({ message: 'tool' }).success, result }
}
`,
  )
  run('vp', ['install'], smokeRoot)
  run('vp', ['exec', 'nuxi', 'prepare'], smokeRoot)

  if (nitroVersion) {
    run(process.execPath, [tsc, '--pretty', 'false', '-p', '.nuxt/tsconfig.server.json'], smokeRoot)
  }

  const endpointTypes = await readFile(join(smokeRoot, '.nuxt/types/endpoints.d.ts'), 'utf8')
  const serverImports = await readFile(
    join(smokeRoot, '.nuxt/types', nitroVersion ? 'server-imports.d.ts' : 'nitro-imports.d.ts'),
    'utf8',
  )

  assertIncludes(endpointTypes, "path: '/api/echo'", 'generated endpoint path')
  assertIncludes(
    endpointTypes,
    'serverResponses: ServerRouteResponsesFor',
    'generated application response contract',
  )
  assertIncludes(serverImports, 'defineEndpoint', 'defineEndpoint server auto-import')
  assertSymbolExcludes(serverImports, 'defineRouteHandler', 'removed server auto-import')
  assertSymbolExcludes(
    serverImports,
    'defineEndpointHandler',
    'defineEndpointHandler server auto-import',
  )
  assertSymbolExcludes(serverImports, 'createResponse', 'createResponse server auto-import')
  assertSymbolExcludes(serverImports, 'respond', 'respond server auto-import')

  run(process.execPath, [tsc, '--pretty', 'false', '-p', '.nuxt/tsconfig.app.json'], smokeRoot)
  run('vp', ['exec', 'nuxi', 'build'], smokeRoot)

  const port = await getAvailablePort()
  application = spawn(process.execPath, ['.output/server/index.mjs'], {
    cwd: smokeRoot,
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: String(port),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  application.stdout.on('data', (chunk) => {
    applicationOutput += chunk
  })
  application.stderr.on('data', (chunk) => {
    applicationOutput += chunk
  })

  const baseURL = `http://127.0.0.1:${port}`
  const schema = await fetchSchema(`${baseURL}/_endpoints/schema`)
  const file =
    schema.paths['/api/upload'].post.requestBody.content['multipart/form-data'].schema.properties
      .file

  assertEqual(file.type, 'string', 'z.file() OpenAPI type')
  assertEqual(file.format, 'binary', 'z.file() OpenAPI format')
  assertEqual(file.contentEncoding, 'binary', 'z.file() OpenAPI content encoding')
  assertEqual(file.contentMediaType, 'text/plain', 'z.file() OpenAPI media type')
  assertEqual(file.maxLength, 5000, 'z.file() OpenAPI maximum length')
  assertEqual(
    schema.paths['/api/echo'].post.responses['503'].content['application/json'].schema.properties
      .error.const,
    'unavailable',
    'application response OpenAPI schema',
  )
  const echo = await fetch(`${baseURL}/api/echo`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'idempotency-key': 'packed-smoke' },
    body: JSON.stringify({ message: 'hello' }),
  })
  assertEqual(echo.status, 201, 'endpoint response status')
  assertEqual((await echo.json()).message, 'hello', 'endpoint response body')
  const tool = await (await fetch(`${baseURL}/api/tools`)).json()
  assertEqual(tool.valid, true, 'server-side contract')
  assertEqual(tool.result.structuredContent.body.message, 'tool', 'MCP invocation')
  await writeFile(
    join(smokeRoot, 'consumer.mjs'),
    `
import { contract } from './generated/contract/index.js'
import { createExternalEndpointClient } from 'nuxt-endpoints/client'
import assert from 'node:assert/strict'
import { createEndpointTesting } from 'nuxt-endpoints/testing'
assert.deepEqual(contract.routes.map(r=>r.path),['/api/echo'])
const remote=createExternalEndpointClient({contract,baseURL:process.argv[2]})
const call=remote('/api/echo',{method:'post',body:{message:'remote'}})
assert.equal((await call).body.message,'remote')
const response = await call.raw()
await createEndpointTesting(contract).assertEndpointResponse('/api/echo',{method:'post',response,expectedStatus:201})
assert.equal((await response.json()).message,'remote')
`,
  )
  run(process.execPath, ['consumer.mjs', baseURL], smokeRoot)
  const page = await fetch(baseURL)
  assertEqual(page.status, 200, 'generated client SSR status')
  assertIncludes(
    await page.text(),
    '<p>direct-client / async-data-client</p>',
    'generated client SSR',
  )
  const platform = nitroVersion
    ? `Nuxt ${nuxtVersion} and Nitro ${nitroVersion}`
    : `Nuxt ${nuxtVersion}`
  console.log(`Packed artifact smoke test passed with ${platform}.`)
} finally {
  await stopApplication(application)
  await rm(smokeRoot, { recursive: true, force: true })
}

function run(command, args, cwd) {
  execFileSync(command, args, { cwd, stdio: 'inherit' })
}

function assertIncludes(source, expected, label) {
  if (!source.includes(expected)) {
    throw new Error(`Missing ${label}: ${expected}`)
  }
}

function assertSymbolExcludes(source, symbol, label) {
  if (new RegExp(`\\b${symbol}\\b`).test(source)) {
    throw new Error(`Unexpected ${label}: ${symbol}`)
  }
}

function assertEqual(actual, expected, label) {
  if (actual !== expected) {
    throw new Error(`Unexpected ${label}: expected ${expected}, received ${actual}`)
  }
}

async function getAvailablePort() {
  const server = createServer()
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  await new Promise((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  )

  if (!address || typeof address === 'string') {
    throw new Error('Could not allocate a port for the packed artifact smoke test.')
  }
  return address.port
}

async function fetchSchema(url) {
  let lastError

  for (let attempt = 0; attempt < 120; attempt += 1) {
    if (application?.exitCode !== null) {
      throw new Error(
        `Packed application exited before serving OpenAPI.\n${applicationOutput.trim()}`,
      )
    }

    try {
      const response = await fetch(url)
      if (response.ok) return response.json()
      lastError = new Error(`OpenAPI returned ${response.status}: ${await response.text()}`)
    } catch (error) {
      lastError = error
    }

    await new Promise((resolve) => setTimeout(resolve, 250))
  }

  throw new Error(
    `Packed application did not serve OpenAPI: ${lastError?.message ?? 'unknown error'}\n${applicationOutput.trim()}`,
  )
}

async function stopApplication(child) {
  if (!child || child.exitCode !== null) return

  const exited = new Promise((resolve) => child.once('exit', resolve))
  child.kill('SIGTERM')
  await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 5000))])
  if (child.exitCode === null) child.kill('SIGKILL')
}
