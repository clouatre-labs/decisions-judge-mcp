# Architecture

decisions-judge-mcp is a small MCP server exposing exactly one tool, `judge`,
over stdio. It answers typed questions about JSON application state using
Cloudflare's Clef decision model via Workers AI.

## Module map

| Module | Role |
| --- | --- |
| `server.mjs` | Entry point (`bin`). MCP server over stdio (newline-delimited JSON-RPC via `serveStdio`); registers the `judge` tool; validates question specs with zod before any provider call; enforces the 256 KiB payload limit; clef is the only backend (`JUDGE_PROVIDER` is no longer read). |
| `core.mjs` | Provider-neutral helpers: MCP envelope construction, fallback envelopes, and the shared question/image validation checks. No network, no provider imports. |
| `hints.mjs` | Caller-visible question hint strings, single-sourced so each literal exists once; imported by `core.mjs` (pre-dispatch validation) and `schema.mjs` (zod fix hints). Imports nothing from `core` or `schema`, so no circular imports. |
| `providers/clef.mjs` | The only backend. Runs Cloudflare's Clef decision model (default `@cf/cloudflare/clef`, a rolling alias with no version pin; a `clef`, `clef-2` or `clef-flash` `model` override selects the same family) through Cloudflare Workers AI; minimal retry (429/transport only, with quota-code 429s failing fast), fail-fast on auth errors, secret redaction in error strings. |
| `schema.mjs` | Zod question specs (`noul`/`choice`/`score`); the caller-visible fix hints it references live in `hints.mjs`. Shared with aptu.dev via the `decisions-judge-mcp/schema` package subpath. |
| `scripts/smoke.mjs`, `scripts/smoke-judge.mjs`, `scripts/smoke-server.mjs` | Smoke tests: MCP stdio initialize handshake and server identity, judge contract (offline stubbed fetch, spawned-server env validation), and server (stdio handshake, clef fixtures, schema subpath). |

## Data flow

1. **MCP client** (Claude Code, codex, goose, pi) sends a `judge` tool call
   over stdio with `{state, questions}` (plus optional `model`, `timeout_ms`,
   preview `images`).
2. **Validation** — zod schemas in `schema.mjs` check question specs
   (`noul`/`choice`/`score`) and emit caller-visible fix hints on malformed
   input; `server.mjs` enforces the payload cap — all before any network call.
3. **Provider** — `providers/clef.mjs` sends one request to Cloudflare
   Workers AI. The provider owns retry (429/transport only) and abort-aware
   timeouts; client disconnects abort in-flight requests.
4. **Response** — raw typed answers plus model/usage metadata are returned to
   the client. Any failure returns `{ fallback: true, error: "..." }` with
   exit code 0 — the judge never blocks the caller.

## Trust boundaries

- **No filesystem writes** — the server never writes to disk. The only file
  access is read-only loading of caller-supplied image paths, validated for
  PNG/JPEG magic bytes, dimensions, and size before upload.
- **No process execution** — no child processes are spawned at request time.
- **Credentials via environment only** — Cloudflare's
  `CLOUDFLARE_API_TOKEN`/`CLOUDFLARE_ACCOUNT_ID` are read from the
  environment at startup; they are never logged, and Cloudflare error strings
  are scrubbed of token and account-id values.
- **Stdio only** — the transport is local stdio; there is no network listener.
  The hosted remote endpoint (`aptu.dev/v1/judge`) is a separate deployment.
