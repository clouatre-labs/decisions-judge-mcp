#!/usr/bin/env node
// MCP server exposing ONE tool: judge, over stdio.
//
// Transport: newline-delimited JSON-RPC over stdin/stdout, for local MCP
// clients (Claude Code, codex, goose, pi).
//
// The judge tool sends application state (object, string, or array) plus typed
// questions (noul / choice / score) to Cloudflare's Clef decision model in a
// single request and returns the raw typed answers plus model/usage metadata.
// Instructions and criteria values accept strings or arbitrary JSON structure.
// Client disconnects abort the in-flight request. Question specs are validated
// before any provider call, and {state, questions} payloads exceeding 256 KiB
// are rejected, both via the shared checks in core.mjs.
//
// Auth: CLOUDFLARE_API_TOKEN + CLOUDFLARE_ACCOUNT_ID.
//
// Any failure returns { fallback: true, error: "..." } with exit code 0 --
// never blocks, never prints the token.

import { createRequire } from "node:module";
import { McpServer } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { z } from "zod";
import { dispatchClef, imageLimitsFor } from "./providers/clef.mjs";
import { questionsSchema } from "./schema.mjs";
import {
  fallbackEnvelope,
  loadImagesFromPaths,
  validateImages,
  validateQuestions,
} from "./core.mjs";

// Startup credential validation: misconfigured Cloudflare variables exit 1.
if (!process.env.CLOUDFLARE_API_TOKEN || process.env.CLOUDFLARE_API_TOKEN.trim() === "") {
  console.error("CLOUDFLARE_API_TOKEN must be set to a non-empty value");
  process.exit(1);
}
if (/\s/.test(process.env.CLOUDFLARE_API_TOKEN)) {
  console.error("CLOUDFLARE_API_TOKEN must not contain whitespace");
  process.exit(1);
}
if (!/^[a-f0-9]{32}$/i.test(process.env.CLOUDFLARE_ACCOUNT_ID ?? "")) {
  console.error("CLOUDFLARE_ACCOUNT_ID must be a 32-character hex account id");
  process.exit(1);
}

// Question specs live in schema.mjs so aptu.dev imports the same definitions.
const modelDescription = "Optional model override: clef, clef-2 or clef-flash; default clef, or the JUDGE_MODEL environment variable when set.";

const inputSchema = z.object({
  state: z
    .union([z.record(z.string(), z.unknown()), z.array(z.unknown()), z.string()])
    .describe(
      "Application state the questions judge, as a JSON object, array, or JSON string.",
    ),
  questions: questionsSchema.describe(
    'Map of name to question spec, passed as an object (never a serialized JSON string): {name: {type: "noul"|"choice"|"score", instructions: "...", criteria?}}. Example: {is_bug: {type: "noul", instructions: "Is this a defect?"}}. score questions cannot reference images.',
  ),
  timeout_ms: z
    .number()
    .int()
    .positive()
    .max(60000)
    .optional()
    .describe("Optional per-request timeout cap in ms (1-60000; defaults to 60000)."),
  model: z
    .string()
    .min(1)
    .optional()
    .describe(modelDescription),
  images: z
    .record(z.string().min(1), z.string().min(1))
    .optional()
    .describe(
      "Optional map of asset name to local PNG/JPEG/WebP file path (max 4 MiB and 16 megapixels per image); each entry must be referenced as <name> in a noul or choice instruction, and score questions cannot reference images.",
    ),
});

const outputSchema = z.object({
  answers: z
    .record(z.string(), z.unknown())
    .optional()
    .describe(
      'Map of name to typed answer: noul -> {type: "noul", noul: number}; choice -> {type: "choice", choice: "<winning option>", probabilities, confidence}; score -> {type: "score", score, confidence, legend, probabilities}.',
    ),
  model: z.string().optional().describe("Producing model id."),
  usage: z
    .record(z.string(), z.unknown())
    .optional()
    .describe("Token usage metadata for the request."),
  fallback: z
    .boolean()
    .describe(
      "True when the judge failed; the request never blocks.",
    ),
  error: z.string().optional().describe("Present only when fallback is true."),
});

const { name, version } = createRequire(import.meta.url)("./package.json");

// Deep copy of a JSON-like value keeping only own enumerable keys except
// "__proto__" (prototype-pollution guard). Strings pass through; arrays and
// plain objects are rebuilt recursively.
function stripProtoKeys(value, depth = 0) {
  if (depth > MAX_DEPTH) throw new Error(`state nesting exceeds ${MAX_DEPTH} levels; flatten the state`);
  if (Array.isArray(value)) return value.map((v) => stripProtoKeys(v, depth + 1));
  if (value && typeof value === "object") {
    const out = {};
    for (const key of Object.keys(value)) {
      if (key !== "__proto__") out[key] = stripProtoKeys(value[key], depth + 1);
    }
    return out;
  }
  return value;
}

// Maximum nesting depth accepted by stripProtoKeys. Enforced explicitly so a
// pathological payload gets a clear fix hint like the payload cap.
const MAX_DEPTH = 100;

// Payload size cap: {state, questions} serialized must stay within 256 KiB.
const MAX_PAYLOAD_BYTES = 262144;

// Provider dispatch: sanitize inputs, enforce the payload cap, then hand off.
// Every error lands in the fallback envelope.
async function judgeHandler({ state, questions, images, timeout_ms, model }, ctx) {
  // Per-request diagnostics: one stderr JSON line per call, plus a best-effort
  // MCP logging notification. Payload contents and credentials never logged.
  const startedAt = performance.now();
  const emitDiagnostics = (result) => {
    try {
      const payload = result?.structuredContent ?? {};
      const latencyMs = Math.round(performance.now() - startedAt);
      const diag = {
        model: payload.model,
        latency_ms: latencyMs,
        usage: payload.usage,
        fallback: payload.fallback,
        ...(payload.error !== undefined ? { error: payload.error } : {}),
      };
      console.error(JSON.stringify(diag));
      try {
        ctx?.mcpReq?.log("info", diag);
      } catch {
        // Logging must never affect the tool result.
      }
    } catch {
      // Diagnostics must never affect the tool result.
    }
  };
  // Sanitization runs inside the try below: a pathological payload (e.g. a
  // state object nested deeper than the nesting limit in stripProtoKeys)
  // lands in the fallback envelope like any other failure.
  let cleanState;
  let cleanQuestions;
  let cleanImages;
  // Pre-dispatch validation, cheap checks first: question specs (including the
  // merged noul instructions/criteria check), then the payload cap, then
  // image cross-validation, then image loading (disk reads last). One try
  // block; the first thrown message takes the single fallback return path
  // below. No check sets state as a side effect.
  let encodedImages = {};
  let validationError = null;
  try {
    cleanState = stripProtoKeys(state);
    cleanQuestions = stripProtoKeys(questions);
    cleanImages = stripProtoKeys(images);
    // Image limits follow the resolved model (request override, else
    // JUDGE_MODEL, else clef); an unknown model is rejected here, before any
    // image check, with the same error text as the provider resolver.
    const imageLimits = imageLimitsFor(model);
    // Specs are validated exactly once per call here, so every malformed spec
    // returns the same fix-hint fallback and no request is sent.
    const specError = validateQuestions(cleanQuestions);
    if (specError !== null) throw new Error(specError);
    // Serialize once and measure UTF-8 bytes (Buffer.byteLength), not UTF-16
    // code units, so non-ASCII payloads cannot slip past the cap.
    const serialized = JSON.stringify({ state: cleanState, questions: cleanQuestions });
    if (Buffer.byteLength(serialized, "utf8") > MAX_PAYLOAD_BYTES) {
      throw new Error("payload exceeds 256 KiB limit");
    }
    validateImages(cleanQuestions, cleanImages);
    encodedImages = loadImagesFromPaths(cleanImages, imageLimits);
  } catch (err) {
    validationError = err && err.message ? err.message : "request validation failed";
  }
  if (validationError !== null) {
    const result = fallbackEnvelope(validationError);
    emitDiagnostics(result);
    return result;
  }
  const result = await dispatchClef(
    { state: cleanState, questions: cleanQuestions, images: encodedImages, timeout_ms, model },
    ctx,
  );
  emitDiagnostics(result);
  return result;
}

// Build the McpServer with the judge tool registered.
function buildServer() {
  const server = new McpServer(
    { name, version },
    {
      instructions:
        "Single 'judge' tool: sends application state plus typed questions (noul/choice/score) to the configured decision model in one request; never blocks. Question shapes and model values are in the tool's input schema.",
      capabilities: { logging: {} },
    },
  );
  server.registerTool(
    "judge",
    {
      description:
        "Ask the configured decision model typed questions (noul yes/no, choice, score) about JSON application state in one request. Returns {answers, model, usage} or {fallback: true, error} and never blocks; pass state as an object, array, or JSON string.",
      inputSchema,
      outputSchema,
      annotations: {
        title: "Judge",
        readOnlyHint: true,
        openWorldHint: true,
      },
    },
    judgeHandler,
  );
  return server;
}

// serveStdio owns per-connection factory instantiation and MCP era
// negotiation (protocolVersion), including the modern-only server/discover
// handler; legacy-pinned clients keep working (default legacy mode: serve).
await serveStdio(() => buildServer());
