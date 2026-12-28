// Nitro supplies the app to each plugin. Only the local dispatch API differs.
export type RuntimeApp =
  | { fetch: (request: Request) => Promise<Response> }
  | { localFetch: (path: string, init: RequestInit) => Promise<Response> }

export async function runtimeServerFetch(
  app: RuntimeApp,
  path: string,
  init: RequestInit,
): Promise<Response> {
  // event.fetch proxies the caller's headers before applying `init`. For a
  // multipart body that would preserve the caller's old boundary after the
  // bridge rebuilt FormData. Nitro's raw localFetch starts a clean request and
  // lets undici generate the matching boundary.
  if ('fetch' in app) {
    return app.fetch(new Request(`http://nuxt-endpoints.local${path}`, init))
  }
  if (typeof FormData !== 'undefined' && init.body instanceof FormData) {
    // Nitro 2's node-local dispatcher does not serialize FormData or add its
    // boundary. A Web Request does both; buffer that encoded representation
    // before handing it to the local dispatcher.
    const encoded = new Request(`http://nuxt-endpoints.local${path}`, init)
    return app.localFetch(path, {
      ...init,
      body: await encoded.arrayBuffer(),
      headers: encoded.headers,
    })
  }
  return app.localFetch(path, init)
}
