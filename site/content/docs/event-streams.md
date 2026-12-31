---
title: Typed event streams
description: Send validated Server-Sent Events and consume them with Fetch or Vue.
---

## Declare events

Use a GET or POST endpoint with one successful representation. Each event name selects its own data schema.

```ts
import { z } from 'zod'

export default defineEndpoint({
  authorization: 'public',
  validate: { body: z.object({ prompt: z.string() }) },
  responses: {
    200: {
      media: 'text/event-stream',
      events: { delta: z.object({ text: z.string() }), done: z.boolean() },
      maxEventBytes: 65536,
    },
    429: z.object({ message: z.string() }),
  },
  handler(event) {
    const text = event.validated.body.prompt
    if (!text) return event.respond(429, { message: 'Please try again later' })
    return event.stream(200, async function* ({ signal }) {
      signal.throwIfAborted()
      yield { comment: 'connected' }
      yield { event: 'delta', id: '1', data: { text } }
      yield { event: 'done', data: true }
    })
  },
})
```

Pass the signal to upstream work and release resources in a generator `finally` block. Guards run before the producer. Explicit approval and idempotency storage are unsupported. Send expected failures after connection as declared events. Unexpected errors terminate the stream.

Each complete frame has a 64 KiB default limit. Use JSON values and schemas whose input and output agree. The server validates each event even in production. The client checks framing, event names and JSON syntax. It does not ship the validators. OpenAPI includes `x-ne-sse-events` for these schemas. The event map makes no guarantee about order or completion.

## Consume a stream

```ts
const request = () =>
  $endpoint('/api/progress', {
    method: 'post',
    body: { prompt: 'Hello' },
  })
const controller = new AbortController()
const result = await request().stream({ signal: controller.signal })
if (result.status === 200) {
  for await (const message of result.events) {
    if (message.event === 'delta') console.log(message.data.text)
  }
} else if (result.status === 429) {
  console.warn(result.body.message)
}
```

Each `.stream()` opens a new request. There is no automatic retry, reconnect or resume. Abort the controller or leave the loop to cancel. Normal await and `.raw()` keep their existing media behavior. Omit `events` for opaque streams.

## Vue

Create the composable during setup. Call `start` from a client interaction or `onMounted`. The scope stops it on disposal. Starting again resets the reducer and cancels the previous request.

```ts
const { data, state, start, stop, failure, error } = useEndpointStream(request, {
  initial: () => '',
  reduce: (text, message) => (message.event === 'delta' ? text + message.data.text : text),
})
```

Read `failure` for HTTP failures and `error` for transport, decoding or reducer errors. State moves from idle through connecting and streaming to complete, stopped or error.
