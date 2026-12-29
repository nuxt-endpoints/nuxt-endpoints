---
name: ne-review
description: Review Nuxt Endpoints changes for regressions across runtime behavior, generated types and Nitro versions. Use for implementation handoff, PR review, release checks and focused verification of review fixes.
---

# Nuxt Endpoints review

## Establish the scope

- For a PR, resolve its actual base and head. Inspect `git diff <base>...<head>` against the
  immediate parent in a stack. Read adjacent PRs only where contracts cross the boundary.
- For local work, include staged, unstaged and relevant untracked files alongside the branch
  changes. Keep unrelated user edits out of the review.
- For a release, compare the previous published tag with the release candidate. Include the
  underlying features even if the release PR only changes versions and the changelog.
- For a follow-up, start with the original failure and the changes since the reviewed revision.

## Review independently

Start from the diff, public contract and callers before reading earlier review comments. For an
implementation handoff, use a fresh read-only review session when available and permitted.
With the PR head checked out, use `codex exec --sandbox read-only review --ephemeral --base <base>`
for committed changes. Use `codex exec --sandbox read-only review --ephemeral --uncommitted`
for local edits.
Only the implementer starts an independent session. If a separate session is unavailable,
inspect the diff yourself and disclose that limitation.

Trace each affected path from caller through the runtime to the observable result. Choose the
relevant checks below. Treat findings from other reviewers as hypotheses to verify.

| Area                     | What to check                                                                                                                                                                                                        |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Authorization and writes | Trace middleware, resource approval and the first side effect. Try denied and already-cancelled requests. Count writes after a retry or concurrent calls.                                                            |
| Routing and platform     | Compare direct HTTP with internal calls under a non-root base URL. Check encoded parameters, overlapping routes and the first request during delayed initialization. Keep H3 differences in `src/runtime/platform/`. |
| Async work and streams   | Exercise cancellation, a late result after a newer request, and failure after the first frame. Bound the read and distinguish server termination from a client timeout.                                              |
| Public contracts         | Compare inferred and generated types with actual status, headers and body. Check invalid input and the configured response-validation mode. Verify that client code does not pull in server-only dependencies.       |

## Verify and report

1. Reproduce the most consequential risks with a focused test or a minimal fixture. Compare the
   same case on the base and candidate when attribution is unclear. Use a disposable checkout
   for probes that write files during a review-only task.
2. Pick the smallest useful checks. For example, run `vp exec vitest run test/authorization.test.ts`
   for policy logic, `vp run test:fixture-types` for generated types, or
   `NUXT_ENDPOINTS_E2E=1 vp exec vitest run test/integration/authorization.test.ts` for real HTTP.
   Follow [CONTRIBUTING.md](../../../CONTRIBUTING.md) for the full pre-PR check.
3. For platform-sensitive behavior, run the same case on the default Nitro 2 setup and native
   Nitro 3. Use a separate disposable checkout for the `nitro3` job setup in
   [CI](../../../.github/workflows/ci.yml). It changes dependencies and fixture files.
   Record which versions actually ran and any missing coverage.
4. In an implementation task, fix confirmed regressions within scope, retain regression tests and
   rerun the affected checks. For a review-only request, report findings without editing the PR.

Lead with actionable findings in severity order. Give the file and line, triggering input, expected
and observed behavior, and supporting evidence. Separate confirmed failures from unverified risks.
If nothing was found, say so and name the checks and gaps. Keep the report local unless the user
requested publication.
