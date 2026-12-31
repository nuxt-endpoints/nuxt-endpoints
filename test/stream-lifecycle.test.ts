import { effectScope, ref, watch } from 'vue'
import { expect, it, vi } from 'vitest'
import { useEndpointStream } from '../src/runtime/use-endpoint-stream'

type Reply = { status: 200; events: AsyncIterable<number> } | { status: 429; body: string }
function setup(first?: () => Reply | Promise<Reply>, reduce = () => 0, initial = () => 0) {
  const signals: AbortSignal[] = []
  const scope = effectScope()
  const stream = scope.run(() =>
    useEndpointStream(
      () => ({
        stream: async ({ signal }): Promise<Reply> => {
          signals.push(signal)
          if (signals.length === 1 && first) return first()
          return new Promise<Reply>(() => {})
        },
      }),
      { initial, reduce },
    ),
  )!
  return { scope, signals, stream }
}

it('retains a replacement started by an abort listener and prevents starts after disposal', async () => {
  const { scope, signals, stream } = setup()
  void stream.start()
  signals[0]!.addEventListener('abort', () => {
    void stream.start()
  })
  stream.stop()
  expect(stream.state.value).toBe('connecting')
  scope.stop()
  await stream.start()
  expect(signals.map((s) => s.aborted)).toEqual([true, true])
})
it('does not replace a restart from a synchronous stopped watcher', () => {
  const { scope, signals, stream } = setup()
  void stream.start()
  const unwatch = watch(
    stream.state,
    (state) => {
      if (state === 'stopped') void stream.start()
    },
    { flush: 'sync' },
  )
  void stream.start()
  unwatch()
  scope.stop()
  expect(signals.map((s) => s.aborted)).toEqual([true, true])
})
it.each(['failure', 'error'] as const)(
  'does not publish stale %s state after a synchronous restart',
  async (key) => {
    const { scope, stream } = setup(() => {
      if (key === 'error') throw new Error('failed')
      return { status: 429, body: 'busy' }
    })
    const unwatch = watch(
      stream[key],
      (value) => {
        if (value) void stream.start()
      },
      { flush: 'sync' },
    )
    await stream.start()
    expect(stream.state.value).toBe('connecting')
    expect(stream[key].value).toBeUndefined()
    unwatch()
    scope.stop()
  },
)
it('discards stale callback results and cancels streams arriving after disposal', async () => {
  const first = setup(
    () => ({
      status: 200,
      events: (async function* () {
        yield 1
      })(),
    }),
    () => {
      void first.stream.start()
      return 42
    },
  )
  await first.stream.start()
  expect(first.stream.data.value).toBe(0)
  first.scope.stop()
  let stop: (() => void) | undefined
  const second = setup(undefined, undefined, () => {
    stop?.()
    return 0
  })
  stop = second.stream.stop
  await second.stream.start()
  expect(second.signals).toHaveLength(0)
  second.scope.stop()
  const close = vi.fn(async () => ({ done: true as const, value: undefined }))
  const third = setup(() => ({
    status: 200,
    events: { [Symbol.asyncIterator]: () => ({ next: close, return: close }) },
  }))
  const start = third.stream.start()
  third.scope.stop()
  await start
  expect(close).toHaveBeenCalledOnce()
})

it('keeps a Ref as reducer state without unwrapping or modifying it on restart', async () => {
  const scope = effectScope()
  const first = ref(0)
  const second = ref(1)
  const initial = vi.fn(() => second).mockReturnValueOnce(first)
  const stream = scope.run(() =>
    useEndpointStream(
      () => ({ stream: async (): Promise<Reply> => ({ status: 429, body: 'busy' }) }),
      { initial, reduce: (state) => state },
    ),
  )!
  try {
    expect(stream.data.value).toBe(first)
    await stream.start()
    expect(stream.data.value).toBe(second)
    expect(first.value).toBe(0)
  } finally {
    scope.stop()
  }
})
