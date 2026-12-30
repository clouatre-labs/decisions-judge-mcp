// Provider-neutral helpers shared by the judge server: MCP envelope
// construction, fallback envelopes, and image validation/loading.
// No network, no provider imports.

import { readFileSync, statSync } from "node:fs";

export function isRateLimit(err) {
  return err?.status === 429;
}

export function envelope(payload) {
  return {
    structuredContent: payload,
    content: [{ type: "text", text: JSON.stringify(payload) }],
  };
}

export function fallbackEnvelope(error) {
  // MCP spec: tool execution errors are reported inside the CallToolResult
  // with isError:true, not as protocol-level JSON-RPC errors.
  return { ...envelope({ fallback: true, error }), isError: true };
}

// Quota-exhausted markers set by providers on a quota-code 429 get the
// allocation-exhausted text (retrying cannot help); other rate limits
// (status 429) get actionable retry-soon text; other API errors append
// " (HTTP N)" when err.status is a number.
export function fallbackFrom(err, defaultMessage) {
  if (err?.quotaExhausted) {
    return fallbackEnvelope("daily free allocation exhausted - resets 00:00 UTC");
  }
  if (isRateLimit(err)) {
    return fallbackEnvelope(`rate limited - retry shortly (HTTP ${err.status})`);
  }
  let message = err && err.message ? err.message : defaultMessage;
  if (err && typeof err.status === "number") message = `${message} (HTTP ${err.status})`;
  return fallbackEnvelope(message);
}

// Cross-check between the top-level images map and the questions that may
// reference it: each image must be referenced by at least one question of any
// type as <name> in instructions.
export function validateImages(questions, images) {
  const imageNames = images && typeof images === "object" ? Object.keys(images) : [];
  if (imageNames.length === 0) return;
  const referenced = new Set();
  for (const spec of Object.values(questions ?? {})) {
    if (typeof spec?.instructions !== "string") continue;
    for (const match of spec.instructions.matchAll(/<([^<>"]+)>/g)) {
      referenced.add(match[1]);
    }
  }
  for (const name of imageNames) {
    if (!referenced.has(name)) {
      throw new Error(
        `images map entry "${name}" is not referenced by any question as <name>; images are accepted only when referenced`,
      );
    }
  }
}

// Identify an image by its leading bytes; null for anything else.
function sniffMime(buf) {
  const head = buf.toString("latin1", 0, 12);
  if (head.startsWith("\x89PNG\r\n\x1a\n")) return "image/png";
  if (head.startsWith("\xff\xd8\xff")) return "image/jpeg";
  if (/^RIFF[^]{4}WEBP/.test(head)) return "image/webp";
  return null;
}

// Read each image file and return {name -> {mime, base64}} for the request.
// Clef checks bytes, pixels and content; the count is checked here, before any
// read, because Clef accepts more images than it reads reliably.
export function loadImagesFromPaths(images, maxImages) {
  const entries = Object.entries(images ?? {});
  if (entries.length > maxImages) {
    throw new Error(
      `images map accepts at most ${maxImages} images per request; got ${entries.length}`,
    );
  }
  const out = {};
  for (const [name, path] of entries) {
    if (/[^A-Za-z0-9_-]/.test(name)) {
      throw new Error(
        `images map key "${name}" contains characters outside [A-Za-z0-9_-]; rename the asset key`,
      );
    }
    let buf;
    try {
      if (!statSync(path).isFile()) throw new Error("not a regular file");
      buf = readFileSync(path);
    } catch {
      throw new Error(`images map entry "${name}": file not readable at the given path`);
    }
    const mime = sniffMime(buf);
    if (!mime) throw new Error(`images map entry "${name}" is not a PNG, JPEG, or WebP file`);
    out[name] = { mime, base64: buf.toString("base64") };
  }
  return out;
}
