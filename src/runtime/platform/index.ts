// Shared platform helpers must also load during route discovery. The form
// bridge imports server-fetch separately because it needs the live Nitro app.
export {
  defineRuntimeHandler,
  getRuntimeMethod,
  getRuntimeWebRequest,
  streamSignal,
  terminateFailedStream,
} from './handler'
export type { RuntimeEvent, RuntimeRouteEvent } from './handler'
export {
  continueRuntimeRendering,
  defineRuntimeMiddleware,
  getRuntimePathname,
  runtimeRedirect,
} from './middleware'
export type { RuntimeMiddlewareNext, RuntimeMiddlewareResult } from './middleware'
export {
  getRuntimeParams,
  getRuntimeQuery,
  getRuntimeRequestHeaders,
  readRuntimeBinaryBody,
  readRuntimeBody,
  readRuntimeFormData,
  readRuntimeTextBody,
} from './request'
export {
  createRuntimeError,
  getRuntimeErrorStatus,
  getRuntimeResponseHeader,
  setRuntimeResponseHeaders,
  setRuntimeResponseStatus,
} from './response'
export type { RuntimeHttpErrorOptions } from './response'
export type { EndpointWireValue } from './wire'
