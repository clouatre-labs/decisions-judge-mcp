// Provider-neutral helpers shared by the judge server: MCP envelope
// construction, fallback envelopes, and pre-dispatch validation of question
// specs and image inputs. No network, no provider imports.

import { readFileSync, statSync } from "node:fs";

export function isRateLimit(err) {
  return err?.status === 429 || err?.status === 529;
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

// Build a fallback envelope from a thrown value: prefer err.message, else the
// default message; rate limits (status 429/529) get actionable retry-soon
// text (with the server's retryAfterMs when provided); other API errors
// append " (HTTP N)" when err.status is a number.
export function fallbackFrom(err, defaultMessage) {
  if (isRateLimit(err)) {
    let message = "rate limited - retry shortly";
    if (typeof err?.retryAfterMs === "number") message += ` (retry after ${err.retryAfterMs}ms)`;
    if (typeof err?.status === "number") message += ` (HTTP ${err.status})`;
    return fallbackEnvelope(message);
  }
  let message = err && err.message ? err.message : defaultMessage;
  if (err && typeof err.status === "number") message = `${message} (HTTP ${err.status})`;
  return fallbackEnvelope(message);
}

// Criteria checks shared by all judge requests. Runs before any question
// construction so malformed questions return the documented fallback error
// (never an API request).
export function validateQuestionSpec(spec, name) {
  // Caller-visible hint prefix: names the offending question so a multi-question
  // request can be fixed in one round-trip. Aggregates only -- never echoes
  // spec content (instructions/criteria values) back to the caller.
  const hint = name ? `questions.${name}: ` : "";
  const hasInstructions =
    spec.instructions !== undefined &&
    spec.instructions !== null &&
    (typeof spec.instructions === "string"
      ? spec.instructions.length > 0
      : typeof spec.instructions === "object");
  if (spec.type === "choice") {
    if (!hasInstructions) {
      throw new Error(`${hint}choice question requires "instructions"; add instructions text naming the question`);
    }
    if (!spec.criteria || Array.isArray(spec.criteria) || typeof spec.criteria !== "object") {
      throw new Error(`${hint}choice question requires "criteria" as an object of {option: description}; add criteria mapping each option name to a description`);
    }
    if (Object.keys(spec.criteria).length < 2) {
      throw new Error(`${hint}choice criteria requires at least 2 options; add more options to the criteria map`);
    }
  } else if (spec.type === "score") {
    if (!hasInstructions) {
      throw new Error(`${hint}score question requires "instructions"; add instructions text naming the question`);
    }
    if (!Array.isArray(spec.criteria) || spec.criteria.length < 2) {
      throw new Error(`${hint}score question requires "criteria" as an ordered array of at least two level descriptions; add criteria like ["low", "high"]`);
    }
  } else if (spec.type === "noul") {
    if (!hasInstructions && !spec.criteria) {
      throw new Error(`${hint}noul question requires "instructions" or "criteria"; add at least one`);
    }
  }
}

// Validates every question spec once, before provider dispatch, so the judge
// returns the same fix-hint fallback. Returns the first error's message, or
// null when all specs are well formed.
export function validateQuestions(questions) {
  for (const [name, spec] of Object.entries(questions ?? {})) {
    try {
      validateQuestionSpec(spec, name);
    } catch (err) {
      return err && err.message ? err.message : "question validation failed";
    }
  }
  return null;
}

// Image asset limits: PNG/JPEG only, 256-1568 px per side, 16 MiB per file.
// Enforced by loadImagesFromPaths before any request.
const IMAGE_MAX_BYTES = 16 * 1024 * 1024;
const IMAGE_MIN_DIM = 256;
const IMAGE_MAX_DIM = 1568;

// Cross-checks between the top-level images map and the questions that may
// reference it. Runs in judgeHandler before any request so malformed
// images/question combinations return the documented fallback error. Images
// are accepted only for noul/choice questions: each image must be referenced
// by at least one such question as <name> in instructions, and score/box
// questions over images are rejected outright.
export function validateImages(questions, images) {
  const imageNames = images && typeof images === "object" ? Object.keys(images) : [];
  if (imageNames.length === 0) return;
  const specs = Object.values(questions ?? {});
  for (const spec of specs) {
    if (spec?.type === "score" || spec?.type === "box") {
      throw new Error(
        `${spec.type} questions are not supported with images; only noul and choice questions may reference the images map`,
      );
    }
  }
  const referenced = new Set();
  for (const spec of specs) {
    if (spec?.type !== "noul" && spec?.type !== "choice") continue;
    if (typeof spec.instructions !== "string") continue;
    for (const match of spec.instructions.matchAll(/<([^<>"]+)>/g)) {
      referenced.add(match[1]);
    }
  }
  for (const name of imageNames) {
    if (!referenced.has(name)) {
      throw new Error(
        `images map entry "${name}" is not referenced by any noul or choice question as <name>; images are accepted only when referenced`,
      );
    }
  }
}

// PNG: 8-byte magic, IHDR width/height as UInt32BE at offsets 16/20.
function pngDimensions(buf) {
  if (
    buf.length < 24 ||
    !buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) ||
    buf.subarray(12, 16).toString("ascii") !== "IHDR"
  ) {
    return null;
  }
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

// JPEG: 0xFFD8FF magic, then scan segment markers for an SOF0/SOF1/SOF2
// frame header carrying the dimensions (height/width, 2 bytes each,
// big-endian, after the 1-byte precision).
function jpegDimensions(buf) {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8 || buf[2] !== 0xff) return null;
  let offset = 2;
  while (offset + 9 <= buf.length) {
    if (buf[offset] !== 0xff) return null;
    const marker = buf[offset + 1];
    if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd9)) {
      offset += 2;
      continue;
    }
    const length = buf.readUInt16BE(offset + 2);
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (offset + 9 > buf.length) return null;
      return { height: buf.readUInt16BE(offset + 5), width: buf.readUInt16BE(offset + 7) };
    }
    offset += 2 + length;
  }
  return null;
}

// Read each image file path, enforce the size/format/dimension limits, and
// return {name -> base64 bytes} for the request. Asset keys are sanitized to
// [A-Za-z0-9_-] (anything else, or a sanitized collision, is rejected with a
// caller-visible hint); every failure throws with a clear message so
// judgeHandler lands it in the fallback envelope.
export function loadImagesFromPaths(images) {
  const imageNames = images && typeof images === "object" ? Object.keys(images) : [];
  const out = {};
  for (const name of imageNames) {
    const sanitized = name.replace(/[^A-Za-z0-9_-]/g, "_");
    if (sanitized !== name) {
      throw new Error(
        `images map key "${name}" contains characters outside [A-Za-z0-9_-]; rename the asset key`,
      );
    }
    if (sanitized in out) {
      throw new Error(`images map key "${name}" collides with an existing asset key after sanitization`);
    }
    const path = images[name];
    if (typeof path !== "string" || path === "") {
      throw new Error(`images map entry "${name}" must be a local file path string`);
    }
    let stats;
    try {
      stats = statSync(path);
    } catch {
      throw new Error(`images map entry "${name}": file not readable at the given path`);
    }
    if (!stats.isFile()) {
      throw new Error(`images map entry "${name}": path is not a regular file`);
    }
    if (stats.size > IMAGE_MAX_BYTES) {
      throw new Error(
        `images map entry "${name}" exceeds the 16 MiB file limit (${stats.size} bytes)`,
      );
    }
    let buf;
    try {
      buf = readFileSync(path);
    } catch {
      throw new Error(`images map entry "${name}": file not readable at the given path`);
    }
    const dims = buf[0] === 0x89 ? pngDimensions(buf) : jpegDimensions(buf);
    if (!dims) {
      throw new Error(`images map entry "${name}" is not a PNG or JPEG file`);
    }
    if (
      dims.width < IMAGE_MIN_DIM ||
      dims.height < IMAGE_MIN_DIM ||
      dims.width > IMAGE_MAX_DIM ||
      dims.height > IMAGE_MAX_DIM
    ) {
      throw new Error(
        `images map entry "${name}" is ${dims.width}x${dims.height}; images must be 256-1568 px per side`,
      );
    }
    out[sanitized] = buf.toString("base64");
  }
  return out;
}
