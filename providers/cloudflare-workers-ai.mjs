// Opt-in Cloudflare Workers AI provider for the judge tool.
//
// Explicit selection only: never inferred from which env vars happen to be
// set. Minimal retry policy: only 429 and transport errors are retried; auth
// (401/403) and other 4xx fail fast. Abort-aware via an AbortController
// combining timeout_ms and the caller's signal.
//
// Clef contract (issue #160):
// POST /client/v4/accounts/{id}/ai/run/@cf/cloudflare/clef with a flat body
// {model, state, questions[, images]}, where `model` is the required body
// selector ("clef" or "clef-flash"). Only clef | clef-flash (also accepted
// in their @cf/cloudflare/<id> forms) are accepted as a model override;
// anything else is rejected before the request. `images` (issue #163) is an array of at most 4
// entries {content_type, base64}, present only when images are supplied.
// The response is unwrapped from result.{answers, model, usage}. Clef is a
// rolling alias with no version pin.
//
// Any surfaced error string is scrubbed of the token and account id values
// before reaching the caller.

const CF_RETRY_LIMIT = 2;
const CF_BACKOFF_MS = 500;

export const CF_DEFAULT_MODEL = "@cf/cloudflare/clef";

// Provider-conditional pre-dispatch validation (issue #202): Clef's strict
// request schema rejects criteria keys on noul questions (HTTP 422), so the
// rejection happens here, before any request, with a fix hint naming the
// offending question. The typesafe-api provider keeps accepting criteria on
// noul (it maps to noul(instructions, criteria) there) and is untouched.
// Criteria values are never echoed back -- the hint names the question and
// the remedy only. Returns the first error's message, or null when every
// spec is acceptable to Clef.
export function validateQuestionsForCf(questions) {
  for (const [name, spec] of Object.entries(questions ?? {})) {
    if (spec?.type === "noul" && spec.criteria !== undefined && spec.criteria !== null) {
      return `questions.${name}: noul question carries "criteria", which the clef provider rejects (HTTP 422); move the criteria text into "instructions"`;
    }
  }
  return null;
}

// Resolve a model override to the URL route and the required body selector
// for the Clef family. Throws before any request for anything else.
export function resolveCfModel(model) {
  if (model === undefined || model === "clef" || model === "@cf/cloudflare/clef") {
    return { route: CF_DEFAULT_MODEL, selector: "clef" };
  }
  if (model === "clef-flash" || model === "@cf/cloudflare/clef-flash") {
    return { route: "@cf/cloudflare/clef-flash", selector: "clef-flash" };
  }
  throw new Error(`cloudflare provider model must be "clef" or "clef-flash" (got "${model}")`);
}

// Cloudflare account ids are 32 hex chars; reject anything else (empty,
// whitespace, path-unsafe characters) before URL interpolation.
const CF_ACCOUNT_ID_RE = /^[a-f0-9]{32}$/i;

// Escape a literal for embedded use in a RegExp.
function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Replace any occurrence of the token or account id values in an error string
// with [redacted] so secrets never surface in fallback envelopes.
function redactSecrets(text, secrets) {
  let out = text;
  for (const secret of secrets) {
    if (secret && secret.length > 0) {
      out = out.replace(new RegExp(escapeRegExp(secret), "g"), "[redacted]");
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

// A usable answers payload is a plain (non-null, non-array) object; arrays and
// other exotic objects fail the check and fall into the fallback envelope.
function isPlainObject(value) {
  return Object.prototype.toString.call(value) === "[object Object]";
}

// Clef accepts at most 4 images per request (issue #163).
const CF_MAX_IMAGES = 4;

// Map the first byte of the decoded image to a MIME type. The server already
// validates PNG/JPEG magic bytes, so anything else is a programming error.
function cfImageContentType(firstByte) {
  if (firstByte === 0x89) return "image/png";
  if (firstByte === 0xff) return "image/jpeg";
  throw new Error("cloudflare provider supports PNG and JPEG images only");
}

// Build the Clef `images` array from the server-encoded {name: base64} map, in
// map key order. The 4-image cap is enforced here, before any request, so an
// oversized set never reaches the API (issue #163).
function buildClefImages(images) {
  if (!images || typeof images !== "object") return [];
  const names = Object.keys(images);
  if (names.length > CF_MAX_IMAGES) {
    throw new Error(`cloudflare provider accepts at most ${CF_MAX_IMAGES} images per request; got ${names.length}`);
  }
  return names.map((name) => {
    const decoded = Buffer.from(String(images[name]), "base64");
    return { content_type: cfImageContentType(decoded[0]), base64: images[name] };
  });
}

export async function cloudflareJudge({ state, questions, images, model, timeout_ms, signal }) {
  const { route, selector } = resolveCfModel(model);
  const clefImages = buildClefImages(images);
  const token = process.env.CLOUDFLARE_API_TOKEN;
  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
  if (!token) {
    throw new Error("cloudflare provider requires CLOUDFLARE_API_TOKEN in the environment");
  }
  if (!accountId) {
    throw new Error("cloudflare provider requires CLOUDFLARE_ACCOUNT_ID in the environment");
  }
  if (!CF_ACCOUNT_ID_RE.test(accountId)) {
    throw new Error("cloudflare provider requires CLOUDFLARE_ACCOUNT_ID to be a 32-character hex account id");
  }

  const redact = (text) => redactSecrets(text, [token, accountId]);

  const controller = new AbortController();
  const onAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener("abort", onAbort, { once: true });
  }
  const timer = timeout_ms
    ? setTimeout(() => controller.abort(), timeout_ms)
    : undefined;
  try {
    if (controller.signal.aborted) throw new Error("request aborted");
    const url = `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/${route}`;
    const body = JSON.stringify({
      model: selector,
      state,
      questions,
      ...(clefImages.length > 0 ? { images: clefImages } : {}),
    });
    let lastErr = null;
    for (let attempt = 0; attempt <= CF_RETRY_LIMIT; attempt++) {
      if (attempt > 0) {
        let t;
        let rejectAbort;
        const onBackoffAbort = () => {
          clearTimeout(t);
          rejectAbort?.(new Error("request aborted"));
        };
        try {
          await new Promise((resolve, reject) => {
            rejectAbort = reject;
            t = setTimeout(resolve, CF_BACKOFF_MS * attempt);
            controller.signal.addEventListener("abort", onBackoffAbort, { once: true });
          });
        } finally {
          controller.signal.removeEventListener("abort", onBackoffAbort);
        }
        if (controller.signal.aborted) throw new Error("request aborted");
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
          signal: controller.signal,
        });
      } catch (err) {
        if (controller.signal.aborted) throw err;
        lastErr = err;
        continue;
      }
      if (res.status === 429 && attempt < CF_RETRY_LIMIT) {
        // Consume/cancel the 429 body before backing off.
        try {
          await res.arrayBuffer();
        } catch {
          res.body?.cancel().catch(() => {});
        }
        lastErr = new Error("cloudflare rate limited");
        lastErr.status = res.status;
        continue;
      }
      let parsed = null;
      try {
        parsed = await res.json();
      } catch {
        parsed = null;
      }
      if (!res.ok) {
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
  } finally {
    if (timer) clearTimeout(timer);
    if (signal) signal.removeEventListener("abort", onAbort);
  }
}
