// Clef provider for the judge tool via Cloudflare Workers AI.
//
// POST /client/v4/accounts/{id}/ai/run/@cf/cloudflare/clef-2 with a flat body
// {model, state, questions[, images]}; `model` is the required body selector.
// `images` is an array of data-URL strings, present only when images are
// supplied. The response is unwrapped from result.{answers, model, usage}.
// Only 429 and transport errors are retried; auth (401/403) and other 4xx
// fail fast. Retry-After on 429 is honored (seconds or HTTP-date, clamped)
// with linear backoff as the fallback. Request and image sizes are left to
// Clef, whose error message reaches the caller. Any surfaced error string is
// scrubbed of the token and account id values first.

import { setTimeout as sleep } from "node:timers/promises";

import { envelope, fallbackFrom } from "../core.mjs";

const RETRY_LIMIT = 2;
const BACKOFF_MS = 500;
const RETRY_AFTER_MAX_MS = 10_000;
export const DEFAULT_TIMEOUT_MS = 60_000;
export const DEFAULT_MODEL = "@cf/cloudflare/clef-2";

// Resolve a model override. The name becomes a URL path segment, so only
// clef[a-z0-9-]* passes; Cloudflare knows which of those exist. maxImages is
// this server's accuracy limit: Clef accepts more images than it reads reliably.
export function resolveModel(model = DEFAULT_MODEL) {
  const selector = /^(?:@cf\/cloudflare\/)?(clef[a-z0-9-]*)$/.exec(model)?.[1];
  if (!selector) {
    throw new Error(`model must be a Clef model name such as "clef-2" (got "${model}")`);
  }
  return { route: `@cf/cloudflare/${selector}`, selector, maxImages: selector === "clef-2" ? 12 : 4 };
}

// Replace any occurrence of the token or account id values in an error
// string with [redacted].
function redactSecrets(text, secrets) {
  let out = text;
  for (const secret of secrets) {
    if (secret && secret.length > 0) {
      out = out.replaceAll(secret, "[redacted]");
    }
  }
  return out;
}

// Never throws: malformed errors[] degrades to null so the HTTP-status
// mapping always has a usable fallback.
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
  } catch {}
  return null;
}

// Cloudflare 429 error-envelope codes that mean the daily free allocation is
// exhausted: retrying cannot help, so these fail fast without any backoff.
const QUOTA_CODES = new Set([3036, 4006]);

// Inspect a parsed 429 body for QUOTA_CODES entries; redacted message or
// null. Never throws on malformed shapes.
function cfQuotaMessage(parsed, redact) {
  try {
    if (!isPlainObject(parsed) || !Array.isArray(parsed.errors)) return null;
    for (const e of parsed.errors) {
      if (e && typeof e === "object" && QUOTA_CODES.has(e.code)) {
        const raw = e.message != null ? String(e.message) : `cloudflare quota code ${e.code}`;
        return redact(raw);
      }
    }
  } catch {}
  return null;
}

// quotaExhausted makes core.mjs fallbackFrom use the allocation-exhausted
// message instead of retry-soon text.
function quotaError(message, status) {
  const err = new Error(message);
  err.status = status;
  err.quotaExhausted = true;
  return err;
}

// A usable answers payload is a plain (non-null, non-array) object.
function isPlainObject(value) {
  return Object.prototype.toString.call(value) === "[object Object]";
}

// Clef receives images as an unnamed array, so each <name> matching an image
// also states its 1-based position. Returns a copy; only string values change.
function numberImageRefs(questions, imageNames) {
  const positions = new Map(imageNames.map((name, i) => [name, i + 1]));
  const number = (ref, name) =>
    positions.has(name) ? `${ref} (image ${positions.get(name)})` : ref;
  return JSON.parse(
    JSON.stringify(questions, (_key, value) =>
      typeof value === "string" ? value.replace(/<([^<>"]+)>/g, number) : value,
    ),
  );
}

// Retry-After: integer seconds or HTTP-date, ms clamped to the retry budget,
// or null when absent/unparsable.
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
  const selected = model ?? process.env.JUDGE_MODEL;
  const { route, selector } = resolveModel(selected);
  // One name order drives both the images array and the <name> numbering.
  const imageNames = images && typeof images === "object" ? Object.keys(images) : [];
  const clefImages = imageNames.map(
    (name) => `data:${images[name].mime};base64,${images[name].base64}`,
  );
  const token = process.env.CLOUDFLARE_API_TOKEN;
  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;

  const redact = (text) => redactSecrets(text, [token, accountId]);

  // Caller disconnect and the timeout cap (default 60000ms) compose into one
  // signal, so a stalled Cloudflare request can never wait forever.
  const sig = AbortSignal.any(
    [signal, AbortSignal.timeout(timeout_ms ?? DEFAULT_TIMEOUT_MS)].filter(Boolean),
  );
  const url = `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/${route}`;
  const body = JSON.stringify({
    model: selector,
    state,
    questions: clefImages.length > 0 ? numberImageRefs(questions, imageNames) : questions,
    ...(clefImages.length > 0 ? { images: clefImages } : {}),
  });
  let lastErr = null;
  let lastWaitMs = BACKOFF_MS;
  for (let attempt = 0; attempt <= RETRY_LIMIT; attempt++) {
    if (attempt > 0) {
      await sleep(lastWaitMs, undefined, { signal: sig }).catch(() => {
        throw sig.reason;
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
      // Quota codes (3036/4006) fail fast with no backoff; any other 429
      // keeps the Retry-After/backoff path. The body is consumed to keep
      // connection hygiene, unless an abort interrupts the read.
      let parsed429 = null;
      try {
        parsed429 = await res.json();
      } catch (err) {
        if (sig.aborted) throw err;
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
    } catch (err) {
      if (sig.aborted) throw err;
      parsed = null;
    }
    if (!res.ok) {
      // Final-attempt 429: still honor quota codes.
      if (res.status === 429) {
        const quotaMessage = cfQuotaMessage(parsed, redact);
        if (quotaMessage !== null) throw quotaError(quotaMessage, res.status);
      }
      let message = cfErrorEnvelopeMessage(parsed, redact) ?? "cloudflare request failed";
      if (parsed?.errors?.[0]?.code === 7000) message += `: model "${selector}"`; // unknown model
      const err = new Error(message);
      err.status = res.status;
      throw err;
    }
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
// signal into clefJudge and maps any failure into the fallback envelope.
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
