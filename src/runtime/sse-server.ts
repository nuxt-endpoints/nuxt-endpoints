import { createResponse, isMediaResponseContract, type StatusResponse } from './response'
import { parseValidator } from './validator'
import type { EndpointDefinition, MediaResponseContract } from './contract'
import type { EndpointMessage, EventSchemas } from './sse'

type Frame<E extends EventSchemas> = EndpointMessage<E> | { comment: string }
type Producer<E extends EventSchemas> = (context: {
  signal: AbortSignal
}) => AsyncIterable<Frame<E>>
export type StreamResponder<D> = D extends {
  responses: { 200: { events: infer E extends EventSchemas } }
}
  ? {
      stream: (
        status: 200,
        producer: Producer<E>,
      ) => StatusResponse<200, ReadableStream<Uint8Array>>
    }
  : {}

export function streamMetadata(definition: EndpointDefinition) {
  const responses = Object.entries(definition.responses ?? {})
  for (const [status, response] of responses) {
    if (!isMediaResponseContract(response) || response.events === undefined) continue
    const { events, maxEventBytes = 65536 } = response
    if (
      status !== '200' ||
      response.media !== 'text/event-stream' ||
      responses.some(([s, r]) => s !== status && (Number(s) < 400 || isMediaResponseContract(r)))
    )
      throw new TypeError('Typed SSE requires a single 200 event stream and JSON errors')
    if (
      definition.idempotency ||
      (typeof definition.authorization === 'object' && definition.authorization.approve)
    )
      throw new TypeError('Typed SSE cannot use idempotency or explicit approval')
    const names = Object.keys(events)
    if (!names.length || names.some((name) => !/^[\w.-]+$/.test(name) || !events[name]))
      throw new TypeError('Invalid SSE event map')
    if (!Number.isSafeInteger(maxEventBytes) || maxEventBytes < 1)
      throw new TypeError('Invalid SSE frame limit')
    return { names, maxEventBytes }
  }
}

function assertJson(value: unknown, ancestors = new Set<object>()) {
  if (
    value === null ||
    typeof value === 'boolean' ||
    typeof value === 'string' ||
    Number.isFinite(value)
  )
    return
  if (
    typeof value !== 'object' ||
    ancestors.has(value) ||
    (!Array.isArray(value) &&
      Object.getPrototypeOf(value) !== Object.prototype &&
      Object.getPrototypeOf(value) !== null)
  )
    throw new TypeError('Expected JSON event data')
  ancestors.add(value)
  for (const item of Object.values(value)) assertJson(item, ancestors)
  ancestors.delete(value)
}

const streams = new WeakMap<object, MediaResponseContract>()
export function isValidatedStream(value: unknown, contract: MediaResponseContract) {
  return !!value && typeof value === 'object' && streams.get(value) === contract
}

export function streamResponder(
  contract: MediaResponseContract,
  signal: AbortSignal,
  onFailure?: () => void,
) {
  const schemas = contract.events!
  return (status: 200, producer: Producer<EventSchemas>) => {
    const local = new AbortController()
    const encoder = new TextEncoder()
    let iterator: AsyncIterator<Frame<EventSchemas>> | undefined
    function close() {
      signal.removeEventListener('abort', abort)
      if (local.signal.aborted) return
      local.abort()
      return iterator?.return?.().then(() => {})
    }
    function abort() {
      void close()?.catch(() => {})
    }
    signal.addEventListener('abort', abort, { once: true })
    if (signal.aborted) abort()
    const body = new ReadableStream<Uint8Array>(
      {
        async pull(controller) {
          try {
            local.signal.throwIfAborted()
            iterator ??= producer({ signal: local.signal })[Symbol.asyncIterator]()
            const next = await iterator.next()
            if (next.done) {
              controller.close()
              await close()
              return
            }
            const message = next.value
            let frame: string
            if ('comment' in message) {
              if (typeof message.comment !== 'string' || /[\r\n]/.test(message.comment))
                throw new TypeError()
              frame = ': ' + message.comment + '\n\n'
            } else {
              const { event, data, id } = message
              if (
                typeof event !== 'string' ||
                !Object.hasOwn(schemas, event) ||
                (id !== undefined &&
                  (typeof id !== 'string' ||
                    !id.isWellFormed() ||
                    /[\r\n]/.test(id) ||
                    id.includes('\0')))
              )
                throw new TypeError()
              assertJson(data)
              const parsed = await parseValidator(schemas[event]!, data)
              if (!parsed.success) throw new TypeError()
              assertJson(parsed.value)
              frame =
                (id === undefined ? '' : 'id: ' + id + '\n') +
                'event: ' +
                event +
                '\ndata: ' +
                JSON.stringify(parsed.value) +
                '\n\n'
            }
            const bytes = encoder.encode(frame)
            if (bytes.length > (contract.maxEventBytes ?? 65536)) throw new RangeError()
            local.signal.throwIfAborted()
            controller.enqueue(bytes)
          } catch {
            if (!local.signal.aborted) {
              console.error('[nuxt-endpoints] SSE producer failed')
              onFailure?.()
            }
            controller.error(new Error('SSE stream terminated'))
            await close()
          }
        },
        cancel: close,
      },
      { highWaterMark: 0 },
    )
    streams.set(body, contract)
    return createResponse(status, body)
  }
}
