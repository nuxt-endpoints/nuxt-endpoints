# Contributing to Nuxt Endpoints

Thanks for your interest in contributing! The project is in beta, so issues, questions, and small focused pull requests are all welcome.

## Project layout

- `src/` — the Nuxt module and its runtime (`src/runtime/`).
- `playground/` — a Nuxt app used for manual testing (`vp run dev`).
- `site/` — the documentation site (`vp run site:dev`).
- `docs/` — maintainer architecture, migration, and release notes.
- `test/` — unit tests and the Nuxt integration test fixture.

## Getting set up

Requires Node 22.19+, 24.11+, or 26+ and [Vite+](https://viteplus.dev).

The `tsc` command resolves to TypeScript 7. Build tooling that needs the
Compiler API resolves `typescript` to the official TypeScript 6 compatibility
package until the TypeScript 7 API is available.

```bash
vp install
vp run dev:prepare   # stub build + prepare (run once, and after changing module entry points)
vp run dev           # playground with the module loaded
```

## Before opening a pull request

Run the full check — CI runs the same command:

```bash
vp run check
```

It covers formatting (`oxfmt`), source linting (`oxlint`), the site's Nagi CSS contract (`eslint`), type checks, unit tests, and the Nuxt integration tests. Useful subsets while iterating:

```bash
vp run test            # unit tests
vp run test:e2e        # integration tests through a real Nuxt build
vp run typecheck       # module types
vp run lint:css        # Nuxt ESLint + Nagi CSS for the documentation site
vp run fmt             # apply formatting
```

## Guidelines

- Keep pull requests focused on one change. Small PRs get reviewed quickly.
- Add or update tests for behavior changes; the integration fixture in `test/` verifies route discovery, generated types, client typing, runtime responses, and OpenAPI output.
- Public API is not stable yet (pre-1.0). Breaking-change proposals are fine, but open an issue first so the design can be discussed.
- User documentation lives in `site/content/docs/` and the README. Maintainer
  architecture and migration notes live in `docs/`. Doc-only PRs are welcome.

## Preparing releases

Use Conventional Commit titles for squash merges that should appear in release
notes. Use `fix:` for bug fixes, `feat:` for features, and `!` or a
`BREAKING CHANGE:` footer for breaking changes.

Release Please updates the version and changelog in a release PR. Merge it once
CI and CodeRabbit pass. Release Please then publishes the GitHub Release, which
starts the existing npm staging workflow. A package maintainer approves the
staged version on npm with two-factor authentication.

To enable Release Please, install a dedicated GitHub App on this repository
with **Contents** and **Pull requests** read/write permissions. Store its
private key in the `RELEASE_PLEASE_APP_PRIVATE_KEY` Actions secret and its
client ID in the `RELEASE_PLEASE_APP_CLIENT_ID` Actions variable. Set the
variable after the secret. The app's token lets its PRs and releases trigger
the existing GitHub Actions workflows. The app uses the same branch rules
as other contributors.

Before enabling Release Please, set the repository Actions variable
`NPM_TRUSTED_PUBLISHING_ENABLED` to `true` and configure npm trusted publishing
for `release.yml` in the `npm` environment with permission to stage packages.

If npm staging was skipped for a published GitHub Release, use this recovery
process:

1. Run `vp exec npm view nuxt-endpoints dist-tags --registry https://registry.npmjs.org`
   to compare the release version with the current npm distribution tag.
   The workflow uses `latest` for stable releases and `next` for prereleases.
   Skip recovery if the tag already points to the target version or a newer one.
2. Correct the configuration and select **Re-run all jobs** on the tag's
   **Stage npm release** run. If the run is no longer eligible for a rerun,
   use the next release to deliver the changes.
3. Verify that **Stage package on npm** succeeds. Coordinate with the other
   maintainers so one person handles approvals for the affected dist-tag.
   Pause other approvals for that tag while this person checks the staged
   version, rechecks the live tag, and approves the recovery on npm. If the
   live tag already points to the same version or a newer one, skip approval.
   Resume other approvals once the recovery decision is complete.

## Reporting bugs

Please include:

- The `defineRouteHandler({...})` route definition and handler involved.
- The schema library and its version (Zod v4 / Valibot / Effect).
- Nuxt and `nuxt-endpoints` versions.
- What you expected, and what happened instead — generated-type issues are easiest to fix with a minimal reproduction repo.

## License

By contributing, you agree that your contributions are licensed under the [MIT License](./LICENSE).
