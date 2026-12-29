import { verifyInvocation } from './platform/invocation'
import { defineRuntimeMiddleware } from './platform/middleware'

export default defineRuntimeMiddleware(verifyInvocation)
