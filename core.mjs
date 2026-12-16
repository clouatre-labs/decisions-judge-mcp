// Provider-neutral helpers shared by the judge server: MCP envelope
// construction, fallback envelopes, and pre-dispatch validation of question
// specs and image inputs. No network, no provider imports.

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

// Build a fallback envelope from a thrown value: quota-exhausted markers set
// by providers on a quota-code 429 get the allocation-exhausted text (retrying
// cannot help); other rate limits (status 429) get actionable retry-soon text;
// other API errors append " (HTTP N)" when err.status is a number.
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
    if (!hasInstructions) {
      throw new Error(`${hint}noul question requires "instructions"; add instructions text naming the question`);
    }
    if (spec.criteria !== undefined && spec.criteria !== null) {
      const c = spec.criteria;
      const valid =
        c &&
        !Array.isArray(c) &&
        typeof c === "object" &&
        Object.keys(c).length === 2 &&
        typeof c.true === "string" &&
        typeof c.false === "string";
      if (!valid) {
        throw new Error(`${hint}noul criteria must be an object of {true: description, false: description} (what yes and no mean); other shapes get HTTP 422 from the clef provider`);
      }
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

// Image asset limits per Cloudflare's Clef docs: PNG/JPEG/WebP, 4 MiB and
// 16 megapixels per image, 8 MiB total decoded, max 4 images. Enforced by
// loadImagesFromPaths before any request. The count and total caps are
// per-model (see imageLimitsFor in providers/clef.mjs): clef-2 allows 12
// images and 16 MiB total decoded; these defaults cover clef and clef-flash.
const IMAGE_MAX_BYTES = 4 * 1024 * 1024;
const IMAGE_MAX_PIXELS = 16_000_000;
export const DEFAULT_IMAGE_LIMITS = {
  maxImages: 4,
  maxTotalDecodedBytes: 8 * 1024 * 1024,
};

// Cross-checks between the top-level images map and the questions that may
// reference it. Runs in judgeHandler before any request so malformed
// images/question combinations return the documented fallback error. Images
// are accepted only for noul/choice questions: each image must be referenced
// by at least one such question as <name> in instructions, and score
// questions over images are rejected outright.
export function validateImages(questions, images) {
  const imageNames = images && typeof images === "object" ? Object.keys(images) : [];
  if (imageNames.length === 0) return;
  const specs = Object.values(questions ?? {});
  for (const spec of specs) {
    if (spec?.type === "score") {
      throw new Error(
        "score questions are not supported with images; only noul and choice questions may reference the images map",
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

// WebP: RIFF container ("RIFF" at 0, "WEBP" at 8); the chunk fourcc at 12
// selects the bitstream: "VP8 " lossy (14-bit LE dimensions after the 6-byte
// start code), "VP8L" lossless (14-bit width-1/height-1 packed in 4 bytes at
// 21), "VP8X" extended (24-bit LE width-1/height-1 at 24/27). Anything else
// is not a decodable WebP here.
function webpDimensions(buf) {
  if (
    buf.length < 12 ||
    buf.subarray(0, 4).toString("ascii") !== "RIFF" ||
    buf.subarray(8, 12).toString("ascii") !== "WEBP"
  ) {
    return null;
  }
  const fourcc = buf.subarray(12, 16).toString("ascii");
  if (fourcc === "VP8 ") {
    if (buf.length < 30 || buf[23] !== 0x9d || buf[24] !== 0x01 || buf[25] !== 0x2a) return null;
    return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
  }
  if (fourcc === "VP8L" && buf.length >= 25) {
    const bits = buf.readUInt32LE(21);
    return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
  }
  if (fourcc === "VP8X" && buf.length >= 30) {
    return { width: buf.readUIntLE(24, 3) + 1, height: buf.readUIntLE(27, 3) + 1 };
  }
  return null;
}

// Read each image file path, enforce the Cloudflare-documented limits (4 MiB
// and 16 megapixels per image, plus the per-model total/count caps from
// `limits`, defaulting to clef/clef-flash: 8 MiB total, max 4 images), and
// return {name -> {mime, base64}} for the request. The count cap and the
// total cap are checked from file stats before any file is read. Asset keys
// are sanitized to [A-Za-z0-9_-] (anything else is rejected with a
// caller-visible hint); every failure throws with a clear message so
// judgeHandler lands it in the fallback envelope.
export function loadImagesFromPaths(images, limits = DEFAULT_IMAGE_LIMITS) {
  const totalMiB = Math.round(limits.maxTotalDecodedBytes / (1024 * 1024));
  const imageNames = images && typeof images === "object" ? Object.keys(images) : [];
  for (const name of imageNames) {
    if (name.replace(/[^A-Za-z0-9_-]/g, "_") !== name) {
      throw new Error(
        `images map key "${name}" contains characters outside [A-Za-z0-9_-]; rename the asset key`,
      );
    }
    if (typeof images[name] !== "string" || images[name] === "") {
      throw new Error(`images map entry "${name}" must be a local file path string`);
    }
  }
  // Stat every file before reading any: the 8 MiB total cap fires first (so a
  // large set is rejected without reading anything), then the count cap, then
  // any stat failure recorded along the way.
  let totalBytes = 0;
  let statError = null;
  for (const name of imageNames) {
    let stats;
    try {
      stats = statSync(images[name]);
      if (!stats.isFile()) throw new Error("not a regular file");
    } catch {
      statError ??= new Error(`images map entry "${name}": file not readable at the given path`);
      continue;
    }
    if (stats.size > IMAGE_MAX_BYTES) {
      throw new Error(
        `images map entry "${name}" exceeds the 4 MiB per-image limit (${stats.size} bytes)`,
      );
    }
    totalBytes += stats.size;
  }
  if (totalBytes > limits.maxTotalDecodedBytes) {
    throw new Error(
      `images exceed the ${totalMiB} MiB total limit (${totalBytes} bytes across ${imageNames.length} images); use smaller images`,
    );
  }
  if (imageNames.length > limits.maxImages) {
    throw new Error(
      `images map accepts at most ${limits.maxImages} images per request; got ${imageNames.length}`,
    );
  }
  if (statError !== null) throw statError;
  const MIME_BY_MAGIC = [
    [0x89, "image/png", pngDimensions],
    [0xff, "image/jpeg", jpegDimensions],
    [0x52, "image/webp", webpDimensions],
  ];
  const out = {};
  for (const name of imageNames) {
    let buf;
    try {
      buf = readFileSync(images[name]);
    } catch {
      throw new Error(`images map entry "${name}": file not readable at the given path`);
    }
    const entry = MIME_BY_MAGIC.find(([magic]) => buf[0] === magic);
    const dims = entry ? entry[2](buf) : null;
    if (!dims) {
      throw new Error(`images map entry "${name}" is not a PNG, JPEG, or WebP file`);
    }
    if (dims.width * dims.height > IMAGE_MAX_PIXELS) {
      throw new Error(
        `images map entry "${name}" is ${dims.width}x${dims.height}; images must be at most 16 megapixels`,
      );
    }
    out[name] = { mime: entry[1], base64: buf.toString("base64") };
  }
  return out;
}
