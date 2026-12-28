import { formRoutes } from '#nuxt-endpoints/form-routes'
import type { EndpointFormRouteEntry } from '../codegen/form-routes'
import type { RuntimeApp } from './platform/server-fetch'
import { setFormRoutes } from './form-routes-state'

/** Initializes only the generated native-form projection map. */
export default function initializeFormRoutes(app: RuntimeApp) {
  setFormRoutes(app, formRoutes as Readonly<Record<string, EndpointFormRouteEntry>>)
}
