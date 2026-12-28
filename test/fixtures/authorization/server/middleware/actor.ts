export default defineEndpointMiddleware({
  provide(event) {
    return event.context.actor
  },
})
