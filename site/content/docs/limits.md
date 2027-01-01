---
title: Limits
description: Supported platform versions, current constraints, and upstream integration plans.
---

The core endpoint flow is usable, but OpenAPI metadata, discovery, and release polish are intentionally conservative.

## Supported platform line

See [Compatibility](/docs/getting-started#compatibility) for the currently supported Nuxt, Nitro, and H3 versions and what that support statement does and does not claim.

## Known constraints

### Endpoint discovery evaluates contract-defining modules

On the Nuxt 4 line, each canonical endpoint route module is evaluated with Jiti
during type generation so its contract metadata can be read. Keep route
top-level code and its imported dependency graph deterministic; do not open
database connections or start other runtime infrastructure there. Put
request-time wiring in `server/endpoints/runtime.ts`. Routes that do not use
the canonical endpoint authoring form are skipped.

Production builds use Jiti’s process-wide module cache. If you run multiple
builds programmatically, start a fresh Node.js process for each build so
changes to routes and shared schemas take effect. Development and
`nuxt prepare` keep this cache disabled.

Keep contract imports acyclic and let import errors propagate. If a route
catches a failed import in a cycle or a shared lazy loader, Jiti can reuse
a partially initialized module in production. A later route may then see an
undefined export or miss the original error.

### Endpoint discovery fails closed

On both Nitro 2 and Nitro 3, generation stops if Jiti cannot evaluate a `defineEndpoint` module or its default export lacks route metadata. Partial contracts are not reconstructed from source parsing because that could make client types, runtime metadata, and OpenAPI disagree. Ordinary Nitro routes remain unaffected.

### Catch-all and optional-parameter routes cannot declare endpoints

A route whose template contains a catch-all (`[...slug]`) or optional parameter cannot export an endpoint definition: the generated client cannot build those URLs correctly and OpenAPI has no honest representation for them, so the build fails with an explanation instead of producing silently broken output. Keep such routes as plain `defineEventHandler` handlers. Catch-all support is a designed-but-deferred candidate in the roadmap; optional path parameters are rejected permanently because OpenAPI cannot express them.

### Response bodies are JSON-first

Request bodies accept [media-type maps](/docs/endpoints#request-media-types) — JSON, URL-encoded forms, multipart uploads, and raw text. Validated response bodies are JSON: a validated status may be labelled with a `+json` profile such as `application/problem+json`, and nothing else.

Everything non-JSON goes through the single [media response](/docs/endpoints#media-responses) door. It carries its own media type, reaches OpenAPI, and can offer several representations negotiated from `Accept` — but nothing about its payload is validated, and its chunks are not typed. Use [Low-level HTTP](/docs/low-level-http) for redirects, proxies, and native Web Responses that should not be modelled as a status at all.

Contracted JSON responses use the supported Nitro line's wire-type mapping. Native `Response`, files, and custom response parsers are outside the generated JSON body type.

### Schema conversion depends on converter support

Unsupported Zod or Valibot constructs fail according to their converter libraries.

## Planned work

- Work with H3, Nitro, and Nuxt on stable build-time route contracts and event metadata.
- Add first-class endpoint metadata for OpenAPI-specific fields.
- Add better component and reference controls for shared schemas.
- Add Nuxt 5 coverage to the published support matrix when its integration APIs stabilize.
