// Clef provider for the judge tool via Cloudflare Workers AI.
//
// POST /client/v4/accounts/{id}/ai/run/@cf/cloudflare/clef with a flat body
// {model, state, questions[, images]}, where `model` is the required body
// selector ("clef", "clef-2" or "clef-flash"). Only clef | clef-2 | clef-flash (also accepted
// as full @cf/cloudflare/<id> forms) are accepted as a model override;
// anything else is rejected before the request. `images` is an array of
// data-URL strings (data:image/<fmt>;base64,...), present only when
// images are supplied. The response is unwrapped from
// result.{answers, model, usage}. Clef is a rolling alias with no version pin.
//
// Minimal retry policy: only 429 and transport errors are retried; auth
// (401/403) and other 4xx fail fast. Retry-After on 429 is honored (seconds
// or HTTP-date, clamped) with linear backoff as the fallback. Abort-aware via
// AbortSignal.any composing the caller's signal and the timeout_ms cap
// (default 60000ms). The serialized request body is capped at 13 MiB before
// any fetch (Cloudflare's documented request limit).
//
// Any surfaced error string is scrubbed of the token and account id values
// before reaching the caller.

import { setTimeout as sleep } from "node:timers/promises";

import { envelope, fallbackFrom } from "../core.mjs";

const RETRY_LIMIT = 2;
const BACKOFF_MS = 500;
const RETRY_AFTER_MAX_MS = 10_000;
export const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_BODY_BYTES = 13_631_488; // 13 MiB

export const DEFAULT_MODEL = "@cf/cloudflare/clef";

// Resolve a model override to the URL route and the required body selector
// for the Clef family. Throws before any request for anything else.
export function resolveModel(model) {
  if (model === undefined || model === "clef" || model === "@cf/cloudflare/clef") {
    return { route: DEFAULT_MODEL, selector: "clef" };
  }
  if (model === "clef-2" || model === "@cf/cloudflare/clef-2") {
    return { route: "@cf/cloudflare/clef-2", selector: "clef-2" };
  }
  if (model === "clef-flash" || model === "@cf/cloudflare/clef-flash") {
    return { route: "@cf/cloudflare/clef-flash", selector: "clef-flash" };
  }
  throw new Error(`cloudflare provider model must be "clef", "clef-2" or "clef-flash" (got "${model}")`);
}

// Per-model image limits: Cloudflare documents 4 images / 8 MiB total decoded
// for clef and clef-flash; clef-2 accepts 32 images (12 recommended when each
// image gets its own answer) and 16 MiB total decoded, so the recommended 12
// is the cap. Per-image limits (4 MiB / 16 megapixels) are shared by all
// models and stay in core.mjs.
export const IMAGE_LIMITS = {
  clef: { maxImages: 4, maxTotalDecodedBytes: 8 * 1024 * 1024 },
  "clef-flash": { maxImages: 4, maxTotalDecodedBytes: 8 * 1024 * 1024 },
  "clef-2": { maxImages: 12, maxTotalDecodedBytes: 16 * 1024 * 1024 },
};

// Image limits for a request: the model override wins, otherwise the
// JUDGE_MODEL environment variable, otherwise clef. Unknown values are
// rejected here (via resolveModel, same error text) before any image check.
export function imageLimitsFor(model) {
  const { selector } = resolveModel(model ?? process.env.JUDGE_MODEL);
  return IMAGE_LIMITS[selector];
}

// Replace any occurrence of the token or account id values in an error string
// with [redacted] so secrets never surface in fallback envelopes.
function redactSecrets(text, secrets) {
  let out = text;
  for (const secret of secrets) {
    if (secret && secret.length > 0) {
      out = out.replaceAll(secret, "[redacted]");
    }
  }
  return out;
}

// Total: never throws, whatever shape `body` takes. Any malformed errors[]
// (non-array, non-object items, non-string message, missing message) degrades
// to a best-effort string or null so the HTTP-status error mapping always has
// a usable fallback.
function cfErrorEnvelopeMessage(body, redact) {
  try {
    if (Array.isArray(body?.errors) && body.errors.length > 0) {
      const messages = body.errors
        .map((e) => {
          const raw = e && typeof e === "object" && e.message != null ? String(e.message) : String(e);
          return redact(raw);
        })
        .filter(Boolean);
      if (messages.length > 0) return messages.join("; ");
    }
  } catch {
    // Intentionally swallowed: the caller falls back to the HTTP status and
    // generic text.
  }
  return null;
}

// Cloudflare 429 error-envelope codes that mean the daily free allocation is
// exhausted (model capacity / daily free tier). Unlike an ordinary rate limit,
// retrying cannot help, so these fail fast without any backoff.
const QUOTA_CODES = new Set([3036, 4006]);

// Inspect a parsed 429 body for errors[].code entries in QUOTA_CODES. Returns
// the redacted Cloudflare message when found, null otherwise (or for any
// malformed shape). Never throws: JSON parsing happens at the call site and
// any non-object body degrades to null here.
function cfQuotaMessage(parsed, redact) {
  try {
    if (!isPlainObject(parsed) || !Array.isArray(parsed.errors)) return null;
    for (const e of parsed.errors) {
      if (e && typeof e === "object" && QUOTA_CODES.has(e.code)) {
        const raw = e.message != null ? String(e.message) : `cloudflare quota code ${e.code}`;
        return redact(raw);
      }
    }
  } catch {
    // Intentionally swallowed: quota detection is best-effort.
  }
  return null;
}

// Build the fail-fast error for a quota-exhausted 429: carries the
// quotaExhausted flag so core.mjs fallbackFrom maps it to the
// allocation-exhausted message instead of the retry-shortly text.
function quotaError(message, status) {
  const err = new Error(message);
  err.status = status;
  err.quotaExhausted = true;
  return err;
}

// A usable answers payload is a plain (non-null, non-array) object; arrays and
// other exotic objects fail the check and fall into the fallback envelope.
function isPlainObject(value) {
  return Object.prototype.toString.call(value) === "[object Object]";
}

// Build the Clef `images` array: data-URL strings in map key order, straight
// from the loader's {mime, base64} output (no re-decode).
function buildClefImages(images) {
  if (!images || typeof images !== "object") return [];
  return Object.keys(images).map((name) => `data:${images[name].mime};base64,${images[name].base64}`);
}

// Retry-After from a 429 response: integer seconds or an HTTP-date. Returns
// the wait in ms clamped to the retry budget, or null when absent/unparsable.
function retryAfterMs(value, now = Date.now()) {
  if (typeof value !== "string" || value === "") return null;
  const seconds = Number(value);
  if (Number.isInteger(seconds) && seconds >= 0) {
    return Math.min(seconds * 1000, RETRY_AFTER_MAX_MS);
  }
  const date = Date.parse(value);
  if (!Number.isNaN(date)) {
    return Math.min(Math.max(date - now, 0), RETRY_AFTER_MAX_MS);
  }
  return null;
}

export async function clefJudge({ state, questions, images, model, timeout_ms, signal }) {
  // Request-level model wins; otherwise JUDGE_MODEL provides a deployment
  // default; otherwise clef. Unknown values are rejected before any request.
  const selected = model ?? process.env.JUDGE_MODEL;
  const { route, selector } = resolveModel(selected);
  const clefImages = buildClefImages(images);
  // Env is validated once at server startup; here the values are only used.
  const token = process.env.CLOUDFLARE_API_TOKEN;
  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;

  const redact = (text) => redactSecrets(text, [token, accountId]);

  // Compose caller disconnect and the per-request timeout into one signal;
  // either input may be undefined. The timeout cap always applies (default
  // 60000ms), so a stalled Cloudflare request can never wait forever.
  const sig = AbortSignal.any(
    [signal, AbortSignal.timeout(timeout_ms ?? DEFAULT_TIMEOUT_MS)].filter(Boolean),
  );
  const url = `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/${route}`;
  const body = JSON.stringify({
    model: selector,
    state,
    questions,
    ...(clefImages.length > 0 ? { images: clefImages } : {}),
  });
  if (Buffer.byteLength(body, "utf8") > MAX_BODY_BYTES) {
    throw new Error(
      `request body exceeds the 13 MiB cloudflare limit (${Buffer.byteLength(body, "utf8")} bytes); shrink state or images`,
    );
  }
  let lastErr = null;
  let lastWaitMs = BACKOFF_MS;
  for (let attempt = 0; attempt <= RETRY_LIMIT; attempt++) {
    if (attempt > 0) {
      // Signal-aware wait: AbortSignal.any + timers/promises aborts the
      // backoff promptly on caller disconnect or timeout.
      await sleep(lastWaitMs, undefined, { signal: sig }).catch(() => {
        throw new Error("request aborted");
      });
    }
    let res;
    try {
      res = await fetch(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body,
        signal: sig,
      });
    } catch (err) {
      if (sig.aborted) throw err;
      lastErr = err;
      lastWaitMs = BACKOFF_MS * (attempt + 1);
      continue;
    }
    if (res.status === 429 && attempt < RETRY_LIMIT) {
      // Parse the 429 envelope before draining: quota codes (3036/4006) mean
      // the daily free allocation is exhausted, so fail fast on the first
      // attempt with no backoff. Any other 429 keeps the Retry-After/backoff
      // path. The body is consumed in every branch (json, drain, cancel) to
      // keep connection hygiene.
      let parsed429 = null;
      try {
        parsed429 = await res.json();
      } catch {
        try {
          await res.arrayBuffer();
        } catch {
          res.body?.cancel().catch(() => {});
        }
      }
      const quotaMessage = cfQuotaMessage(parsed429, redact);
      if (quotaMessage !== null) throw quotaError(quotaMessage, res.status);
      lastErr = new Error("cloudflare rate limited");
      lastErr.status = res.status;
      lastWaitMs = retryAfterMs(res.headers?.get("retry-after")) ?? BACKOFF_MS * (attempt + 1);
      continue;
    }
    let parsed = null;
    try {
      parsed = await res.json();
    } catch {
      parsed = null;
    }
    if (!res.ok) {
      // Final-attempt 429: still honor the quota codes so a quota response on
      // the last retry maps to the allocation-exhausted message too.
      if (res.status === 429) {
        const quotaMessage = cfQuotaMessage(parsed, redact);
        if (quotaMessage !== null) throw quotaError(quotaMessage, res.status);
      }
      const err = new Error(cfErrorEnvelopeMessage(parsed, redact) ?? "cloudflare request failed");
      err.status = res.status;
      throw err;
    }
    // Defensive unwrap of Cloudflare's REST envelope (result.{answers,
    // model, usage}); unexpected shapes are errors, never crashes.
    const result = parsed && typeof parsed === "object" ? parsed.result : undefined;
    if (parsed?.success !== true || !isPlainObject(result) || !isPlainObject(result.answers)) {
      const err = new Error(
        cfErrorEnvelopeMessage(parsed, redact) ??
          "cloudflare returned an unexpected response envelope",
      );
      err.status = res.status;
      throw err;
    }
    return {
      answers: result.answers,
      model: result.model ?? route,
      usage: result.usage,
      fallback: false,
    };
  }
  throw lastErr ?? new Error("cloudflare request failed");
}

// Dispatch path shared by the judge handler: wires the MCP request's abort
// signal (ctx.mcpReq.signal in SDK v2) into clefJudge and maps any failure
// into the fallback envelope. Any surfaced error string is scrubbed of the
// token and account id values before reaching the caller.
export async function dispatchClef(args, ctx) {
  try {
    const payload = await clefJudge({
      state: args.state,
      questions: args.questions,
      images: args.images,
      model: args.model,
      timeout_ms: args.timeout_ms,
      signal: ctx?.mcpReq?.signal,
    });
    return envelope(payload);
  } catch (err) {
    return fallbackFrom(err, "clef request failed");
  }
}
