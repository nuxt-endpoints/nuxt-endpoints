import { resolveEndpointMock, type EndpointMock } from './testing'

type BrowserRoute = {
  request(): {
    url(): string
    method(): string
    allHeaders(): Promise<Record<string, string>>
    postData(): string | null
  }
  abort(): Promise<void>
  fallback(): Promise<void>
  fulfill(options: { status: number; headers: Record<string, string>; body: string }): Promise<void>
}
export async function installEndpointMocks(
  page: {
    route(pattern: string, handler: (route: BrowserRoute) => Promise<void>): Promise<unknown>
  },
  mocks: readonly EndpointMock[],
  origin: string,
  unmatched: 'bypass' | 'error' = 'bypass',
) {
  await page.route(new URL(origin).origin + '/**', async (route) => {
    let response: Response | undefined
    try {
      const r = route.request()
      response = await resolveEndpointMock(
        mocks,
        new Request(r.url(), {
          method: r.method(),
          headers: await r.allHeaders(),
          body: r.postData(),
        }),
        unmatched,
      )
    } catch (error) {
      // Rejecting a Playwright route handler alone leaves the browser waiting.
      console.error('[nuxt-endpoints] Mock resolution failed', error)
      return route.abort()
    }
    if (!response) return route.fallback()
    await route.fulfill({
      status: response.status,
      headers: Object.fromEntries(response.headers),
      body: await response.text(),
    })
  })
}
