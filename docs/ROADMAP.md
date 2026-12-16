# Roadmap

Where decisions-judge-mcp has been and where it is going. Shipped work is
grounded in the release history; upcoming direction reflects open issues.

## Released (v1.0.0 – v2.0.5)

- **v1.0.x – v1.1.x** — Core `judge` tool over stdio: one request answers
  typed questions (`noul` yes/no probability, `choice`, `score`) about JSON
  application state, with a fallback envelope that never blocks. Hardening
  patches fixed stdio framing so debug logs cannot corrupt the JSON-RPC wire.
- **v1.2.0** — Richer inputs: `state` accepts arrays, `instructions`/`criteria`
  accept structured content, optional per-request `model` override, and
  client-disconnect cancellation stops abandoned requests.
- **v1.3.0** — Opt-in Cloudflare Workers AI provider (`JUDGE_PROVIDER`),
  fail-fast startup on invalid provider or credentials.
- **v1.4.0 – v1.5.0** — Remote access era: opt-in Streamable HTTP transport
  (later removed in favor of the hosted x402 endpoint at `aptu.dev/v1/judge`),
  multi-key handling on rate limits (removed in v1.7.0), `GET /health`,
  graceful keyless startup.
- **v1.6.0** — Decision-pattern prompt template library and schema-description
  guidance so calling models write better questions.
- **v1.7.0** — Caller ergonomics: validation fix hints, whole-request timeout
  via `AbortSignal.any`, removal of unused surfaces (HTTP transport, key
  rotation) to keep the codebase KISS.
- **v1.8.0** — Preview image-backed `noul`/`choice` questions via an optional
  `images` asset map, with server-side validation and a passing accuracy
  rubric re-run.
- **v1.9.0** — Cloudflare provider repointed at Cloudflare's Clef decision model
  (`clef` | `clef-flash`), judge question schema exported as the
  `decisions-judge-mcp/schema` subpath for aptu.dev, and preview `images`
  accepted on both providers.
- **v1.9.1 – v1.9.2** — Caller-facing schema fixes: required `type` and
  `instructions` advertised in the judge input schema, tool description
  trimmed to two sentences, and both judge providers named in the package
  description.
- **v1.9.3** — Observability and large-state era: deterministic
  `max_tokens_exceeded` responses return a remedy-named fallback (#191),
  schema descriptions preempt recurring caller mistakes (#193), per-request
  diagnostics on stderr and via MCP logging (#192), and the opt-in
  `TYPESAFE_LONG_CONTEXT` danger-zone flag unlocking the 262k-token context
  on jev 1.13/1.14 (#194).
- **v2.0.0** — Clef-only consolidation: the typesafe provider, `@typesafe-ai/sdk`,
  and the typesafe-centric naming removed; provider-neutral helpers moved to
  `core.mjs` and the provider renamed `providers/clef.mjs` (#204). Hardening:
  `JUDGE_PROVIDER` no longer read or validated, a default 60s timeout, and
  Retry-After-aware 429 backoff (#210). Image contract aligned with Cloudflare's
  current Clef docs (PNG/JPEG/WebP, 4 MiB and 16 MP per image, 8 MiB total,
  13 MiB request body) with images sent as documented data URLs (#210); noul
  questions now require `instructions`, with the schema wording matched (#211).

## In flight (v3.0.0, unreleased)

Breaking changes already on `main`, shipping with the next major:

- **MCP prompts removed** — the three prompt templates (`verify-claim`,
  `classify`, `route`) deleted; zero recorded uses across 2,658 logged calls
  (#257).
- **Flat questions schema** — one flat zod schema replaces nested specs
  (#251).
- **Noul criteria** — `noul` questions accept `{true, false}` descriptions of
  what yes and no mean (#254).
- **Hints single-sourced** — caller-visible hint strings moved to `hints.mjs`,
  one literal per message (#259).
- **Provider body cap removed** — the local 13 MiB request-body cap is gone;
  Cloudflare does not enforce it live (#255).

## Upcoming

- **Third judge provider** — evaluate the OpenAI Decisions API as an
  additional backend (#96).
- **Clef-omni evaluation** — Cloudflare added Clef-omni (text/image/audio/
  video, 2026-10-09); extend the clef provider only if multimodal judging
  beyond images becomes a real need.
- **Supply-chain hygiene** — keep the OpenSSF Best Practices badge
  current.
- **Keep it small** — no new transports or surfaces planned; future work
  favors provider quality, validation clarity, and documentation over scope.
