# Nuxt Endpoints

Use `vp` for dependencies and scripts. See [CONTRIBUTING.md](CONTRIBUTING.md) for setup and
the checks to run before opening a PR.

## When to review

Use [$ne-review](.agents/skills/ne-review/SKILL.md) at these points without waiting for a
separate request.

- **Implementation handoff.** Review new features and changes to public APIs, public or generated
  types, authorization, security boundaries, or Nitro/H3 compatibility. Run the review after
  testing and before opening a PR or handing the work back.
- **Release preparation.** Review the combined changes since the previous release, including
  interactions between PRs. Reuse recent evidence for unchanged behavior.

For review fixes, reproduce the reported failure and recheck the affected paths. Broaden the review
if the fix changes another contract or boundary. Skip automatic review for intermediate commits
and documentation-only edits. An explicit review request always takes precedence.

Run the skill once per review scope. If already reviewing, follow its procedure directly without
starting another review. Keep review-only requests read-only.
