<script setup lang="ts">
const features = [
  { name: 'Success response inference', nuxt: true },
  {
    name: 'Status-aware responses',
    detail: 'Narrow the JSON body by HTTP status.',
    nuxt: false,
  },
  {
    name: 'Per-status response schemas',
    detail: 'Declare a body schema for each status.',
    nuxt: false,
    honoDocs: 'https://hono.dev/examples/zod-openapi',
  },
]
</script>

<template>
  <div class="ne-response-comparison">
    <h2 id="response-comparison" class="title">What Nuxt Endpoints adds</h2>
    <div class="unit">
      <table
        class="table"
        aria-labelledby="response-comparison"
        aria-describedby="response-comparison-config"
      >
        <thead class="thead">
          <tr class="row">
            <th class="cell -feature" scope="col">Feature</th>
            <th class="cell" scope="col">Nuxt 4.7</th>
            <th class="cell -module" scope="col">Nuxt + NE</th>
            <th class="cell" scope="col">Hono RPC</th>
          </tr>
        </thead>
        <tbody class="tbody">
          <tr class="row">
            <th class="cell -feature" scope="row">Request &amp; response definitions</th>
            <td class="cell">Handler &amp; helpers</td>
            <td class="cell -module">Single handler definition</td>
            <td class="cell">Middleware &amp; helpers</td>
          </tr>
          <tr class="row">
            <th class="cell -feature" scope="row">Response type source</th>
            <td class="cell">Handler return</td>
            <td class="cell -module">Declared schema, otherwise handler return</td>
            <td class="cell">Handler return</td>
          </tr>
          <tr v-for="feature in features" :key="feature.name" class="row">
            <th class="cell -feature" scope="row">
              {{ feature.name }}
              <small v-if="feature.detail" class="note">{{ feature.detail }}</small>
            </th>
            <td class="cell">
              <span
                class="img"
                role="img"
                :aria-label="feature.nuxt ? 'Supported' : 'Not built in'"
                >{{ feature.nuxt ? '✓' : '—' }}</span
              >
            </td>
            <td class="cell -module">
              <span class="img" role="img" aria-label="Supported">✓</span>
            </td>
            <td class="cell">
              <span class="img" role="img" aria-label="Supported">✓</span>
              <a v-if="feature.honoDocs" class="link" :href="feature.honoDocs">Zod OpenAPI</a>
            </td>
          </tr>
          <tr class="row">
            <th class="cell -feature" scope="row">Resource authorization before success</th>
            <td class="cell">Application checks</td>
            <td class="cell -module">
              <NuxtLink class="link" to="/docs/authorization">Request-bound approval</NuxtLink>
            </td>
            <td class="cell">Application checks in middleware or handlers</td>
          </tr>
        </tbody>
      </table>
    </div>
    <p id="response-comparison-config" class="p">
      This comparison uses <code>experimental.routeTypedFetch</code> on Nuxt 4.7 with Nitro 2.
      <NuxtLink class="link" to="/docs/client#nuxt-fetch-types">
        Nuxt Endpoints also enables <code>client.nativeFetch</code>.
      </NuxtLink>
    </p>
  </div>
</template>

<style scoped>
.ne-response-comparison {
  > .title {
    margin: 0 0 var(--space-250);
    font-size: clamp(var(--text-2xl), 4vw, var(--text-4xl));
    letter-spacing: var(--tracking-display);
  }

  > .p {
    margin: var(--space-100) 0 0;
    color: var(--muted);
    font-size: var(--text-sm);

    > .link {
      color: var(--accent-strong);
    }
  }

  > .unit {
    overflow: hidden;
    border: var(--stroke-default) solid var(--line);
    border-radius: var(--radius-lg);
    background: var(--surface);

    > .table {
      width: 100%;
      table-layout: fixed;
      border-collapse: collapse;

      > :is(.thead, .tbody) {
        > .row {
          > .cell {
            padding: var(--space-200) var(--space-075);
            overflow-wrap: anywhere;
            text-align: center;
            font-size: var(--text-sm);

            &.-feature {
              width: 38%;
              padding-left: clamp(var(--space-100), 2vw, var(--space-300));
              text-align: left;
            }

            &.-module {
              background: var(--surface-soft);
            }

            > .note,
            > .link {
              display: block;
              font-size: var(--text-xs);
            }

            > .note {
              color: var(--muted);
              font-weight: 400;
            }

            > .link,
            > .img {
              color: var(--accent-strong);
            }
          }
        }
      }

      > .tbody {
        > .row {
          border-top: var(--stroke-default) solid var(--line);
        }
      }
    }
  }
}
</style>
