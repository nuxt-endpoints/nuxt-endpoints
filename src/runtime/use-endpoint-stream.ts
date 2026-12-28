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
  const data = shallowRef<S>(options.initial())
  const state = shallowRef<'idle' | 'connecting' | 'streaming' | 'complete' | 'stopped' | 'error'>(
    'idle',
  )
  const failure = shallowRef<Exclude<R, Connected>>()
  const error = shallowRef<unknown>()
  let active: AbortController | undefined
  function stop() {
    if (!active) return
    active.abort()
    active = undefined
    state.value = 'stopped'
  }
  onScopeDispose(stop)
  async function start() {
    stop()
    const controller = new AbortController()
    active = controller
    state.value = 'connecting'
    error.value = failure.value = undefined
    try {
      data.value = options.initial()
      const response = await request().stream({ signal: controller.signal })
      if (controller !== active) return
      if (!('events' in response)) {
        failure.value = response as Exclude<R, Connected>
        state.value = 'error'
        return
      }
      state.value = 'streaming'
      for await (const message of response.events) {
        if (controller !== active) return
        data.value = options.reduce(data.value, message as Message<R>)
      }
      if (controller === active) state.value = 'complete'
    } catch (cause) {
      if (controller === active) {
        error.value = cause
        state.value = 'error'
      }
    } finally {
      if (controller === active) active = undefined
    }
  }
  return { data, state, failure, error, start, stop }
}
