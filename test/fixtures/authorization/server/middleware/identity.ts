export default defineEventHandler((event) => {
  const headers = event.req.headers
  const actor = headers instanceof Headers ? headers.get('x-actor') : headers['x-actor']
  if (actor === 'owner') event.context.actor = actor
})
