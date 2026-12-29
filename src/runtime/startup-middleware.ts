import { waitForEndpointStartup } from './platform/startup'
import { defineRuntimeHandler } from './platform/handler'

export default defineRuntimeHandler(waitForEndpointStartup)
