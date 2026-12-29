import { onScopeDispose, shallowRef, type ShallowRef } from 'vue'

type Connected = { status: 200; events: AsyncIterable<unknown> }
type StreamResult = Connected | { status: number; body: unknown }
type Message<R> = R extends { events: AsyncIterable<infer T> } ? T : never

/** Explicitly started, scoped to the current component or effect scope. */
export function useEndpointStream<R extends StreamResult, S>(
  request: () => { stream(options: { signal: AbortSignal }): Promise<R> },
  options: { initial: () => S; reduce: (state: S, message: Message<R>) => S },
): {
  data: ShallowRef<S>
  state: ShallowRef<'idle' | 'connecting' | 'streaming' | 'complete' | 'stopped' | 'error'>
  failure: ShallowRef<Exclude<R, Connected> | undefined>
  error: ShallowRef<unknown>
  start: () => Promise<void>
  stop: () => void
} {
  // shallowRef(ref) returns its argument. Assign after construction to preserve S.
  const data = shallowRef<S>() as ShallowRef<S>
  data.value = options.initial()
  const state = shallowRef<'idle' | 'connecting' | 'streaming' | 'complete' | 'stopped' | 'error'>(
    'idle',
  )
  const failure = shallowRef<Exclude<R, Connected>>()
  const error = shallowRef<unknown>()
  let active: AbortController | undefined
  let disposed = false

  // Publish ownership before notifying synchronous watchers or abort listeners.
  // Never clear a replacement installed by a callback on the previous request.
  function replace(next?: AbortController) {
    const previous = active
    active = next
    if (!previous) return
    try {
      state.value = 'stopped'
    } finally {
      previous.abort()
    }
  }
  function stop() {
    replace()
  }
  onScopeDispose(() => {
    disposed = true
    stop()
  })

  async function start() {
    if (disposed) return
    const controller = new AbortController()
    const current = () => controller === active
    try {
      replace(controller)
      if (!current()) return
      state.value = 'connecting'
      if (!current()) return
      failure.value = undefined
      if (!current()) return
      error.value = undefined
      if (!current()) return
      const initial = options.initial()
      if (!current()) return
      data.value = initial
      if (!current()) return
      const call = request()
      if (!current()) return
      const response = await call.stream({ signal: controller.signal })
      if (!('events' in response)) {
        if (!current()) return
        failure.value = response as Exclude<R, Connected>
        if (current()) state.value = 'error'
        return
      }
      if (current()) state.value = 'streaming'
      if (!current()) {
        await response.events[Symbol.asyncIterator]().return?.()
        return
      }
      for await (const message of response.events) {
        if (!current()) return
        const value = options.reduce(data.value, message as Message<R>)
        if (!current()) return
        data.value = value
        if (!current()) return
      }
      if (current()) state.value = 'complete'
    } catch (cause) {
      if (!current()) return
      error.value = cause
      if (current()) state.value = 'error'
    } finally {
      if (current()) active = undefined
    }
  }
  return { data, state, failure, error, start, stop }
}
