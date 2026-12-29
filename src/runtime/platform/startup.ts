// Nitro 2 runs plugins synchronously. Keep the initial promise available
// to every concurrent request until handlers and policies have been attached.
let pending: Promise<void> | undefined

export function trackEndpointStartup(ready: Promise<void>) {
  pending = ready
  void ready.then(
    () => {
      if (pending === ready) pending = undefined
    },
    (error) => {
      // Retain the rejection so requests cannot use a partial registry.
      console.error('[nuxt-endpoints] Failed to initialize endpoints', error)
    },
  )
}

export function waitForEndpointStartup() {
  return pending
}
