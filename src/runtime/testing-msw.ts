import { resolveEndpointMock, type EndpointMock } from './testing'

/** Inject MSW's http.all and passthrough so the core package has no MSW dependency. */
export function toMswHandlers<T>(
  mocks: readonly EndpointMock[],
  msw: {
    http: {
      all: (path: string, resolver: (context: { request: Request }) => Promise<Response>) => T
    }
    passthrough: () => Response
  },
  origin: string,
  unmatched: 'bypass' | 'error' = 'bypass',
) {
  return [
    msw.http.all(
      new URL(origin).origin + '/*',
      async ({ request }) =>
        (await resolveEndpointMock(mocks, request, unmatched)) ?? msw.passthrough(),
    ),
  ]
}
