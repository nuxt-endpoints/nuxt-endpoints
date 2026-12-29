export type NitroRouteHandlerDescriptor = {
  handler: string
  route?: string
  method?: string
  middleware?: boolean
  env?: string | readonly string[]
}

export type NitroRouteHandlerSource = {
  scannedHandlers: NitroRouteHandlerDescriptor[]
  options: {
    handlers: NitroRouteHandlerDescriptor[]
    dev?: boolean
    preset?: string
  }
}

export function collectNitroRouteHandlers(
  nitro: NitroRouteHandlerSource,
): NitroRouteHandlerDescriptor[] {
  // Match Nitro's handler registration for both discovery and invocation checks.
  const { dev, preset, handlers } = nitro.options
  const active = new Set([dev ? 'dev' : 'prod', preset])
  if (preset === 'nitro-prerender') active.add('prerender')
  return [...nitro.scannedHandlers, ...handlers].filter(({ env }) => {
    const conditions = (typeof env === 'string' ? [env] : (env ?? [])).filter(Boolean)
    return !conditions.length || conditions.some((condition) => active.has(condition))
  })
}
