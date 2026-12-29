# AGENTS.md

## Project overview

decisions-judge-mcp is an MCP stdio server (Node >= 22, ESM) exposing one `judge` tool backed by Cloudflare's Clef decision model via Workers AI: it sends application state plus typed questions (noul, choice, score) to Clef and returns structured answers; failures return a `{fallback: true, error}` envelope instead of blocking. Layout: `server.mjs` is the entry point, `core.mjs` holds the shared envelope and validation helpers, `schema.mjs` holds the shared judge question schema with its caller-visible fix hints inlined (zod specs, exported as `decisions-judge-mcp/schema`), and `providers/clef.mjs` holds the Clef backend.

## Stack & Commands

npm on Node >= 22 (CI runs Node 26); MCP SDK + zod for schema validation.

```sh
# test:   npm test   # node --check server.mjs + scripts/smoke.mjs, smoke-judge.mjs, smoke-server.mjs
# coverage: npm run test:coverage   # c8, >= 90% lines, wraps npm test
# lint:   npx markdownlint-cli2 "**/*.md"
# format: npx markdownlint-cli2 --fix "**/*.md"
# probe:  node scripts/probe-clef.mjs [model]   # manual, live Clef API; run when a new model ships
```

## Labels and Milestones
- Canonical labels reuse the Conventional Commits type vocabulary: `feat`, `fix`, `docs`, `chore`, `refactor`, `ci`, `testing`, `perf`, plus domain labels (`dependencies`, `security`); do not apply the GitHub synonyms (`enhancement`, `bug`, `documentation`, `github_actions`)
- Meta labels are kept: `good first issue`, `help wanted`, `duplicate`, `invalid`, `question`, `wontfix`
- Milestones are theme-based with a due date; close a milestone when its last issue closes; carry-over work moves to the current quarter milestone (e.g. `Q4 2026`)

## Development standards

- GPG sign and DCO sign-off: `git commit -S --signoff` (every commit)
- Treat all repositories as public; no secrets, API keys, credentials, or PII
- Actions pinned to SHA (not tags); actionlint recommended for local workflow validation
- Training data is stale: verify APIs and versions against installed packages or docs

## Testing

- One happy path and one edge case per behavior; no redundant variations
- AAA pattern (Arrange, Act, Assert); keep each test focused and short

## Releases

Release is exactly two steps:

1. PR bumping `package.json` to the next semver version (the `publish` workflow fails the tag if the version does not match).
2. After it merges: `git tag -s vX.Y.Z` on `main` HEAD and push the tag. The workflow handles signature verification, GitHub Release, and npm publish with provenance.

- Release tags are **immutable**: never delete, re-push, or move a tag that has already been pushed, even to fix a failed release. Fix forward instead (a new PR, then a new patch tag `vX.Y.Z+1`).
- If the publish run fails: report the failure, lay out options, and stop for a human decision. Do not open CI-fix PRs or take destructive actions (tag delete/re-push, workflow edits) mid-release without approval.
- Never modify the release workflow as part of a release; workflow changes go through their own reviewed PR outside a release window.
- The "Bypassed rule violations" audit event on tag push is expected: the Release Tag Protection ruleset grants admins a deliberate `always` bypass; the audit event is the trail. See CONTRIBUTING.md.

## Audits

Audit records live in `docs/audit/` as `YYYY-MM-DD-slug.md`. Follow the existing docs for format (metadata block, Purpose, Methodology, Findings, Summary Table, reproduction commands). Rules:

- Verdicts: CONFIRMED / PARTIAL / REFUTED, defined inline in Methodology.
- Verify claims against installed package sources and the live tree, never training data.
- Historical audits are immutable: formatting fixes and dated follow-up notes only.

## Design references

- CONTRIBUTING.md

## Do not

- Add dependencies without justification in the PR description
- Implement features not specified in the assigned issue
- Modify files outside the scope of the assigned issue

## Issues and pull requests

Before writing an issue or PR body, run `gh repo view --json issueTemplates,pullRequestTemplates` and fill in every heading of the matching template. Issue templates are inherited from [clouatre-labs/.github](https://github.com/clouatre-labs/.github); only the PR template is local.
