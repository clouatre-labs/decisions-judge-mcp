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
import { clefJudge, validateNoulCriteria } from "./providers/clef.mjs";
import { REGISTERED_PROMPTS } from "./prompts.mjs";
import { questionsSchema } from "./schema.mjs";
import {
  envelope,
  fallbackEnvelope,
  fallbackFrom,
  loadImagesFromPaths,
  validateImages,
  validateQuestions,
} from "./core.mjs";

// Startup provider selection: JUDGE_PROVIDER is read exactly once, at server
// startup. Only "clef" is accepted (default).
const provider = process.env.JUDGE_PROVIDER || "clef";
if (provider !== "clef") {
  console.error(`JUDGE_PROVIDER must be "clef" (got "${provider}")`);
  process.exit(1);
}
if (!process.env.CLOUDFLARE_API_TOKEN || process.env.CLOUDFLARE_API_TOKEN.trim() === "") {
  console.error("CLOUDFLARE_API_TOKEN must be set to a non-empty value");
  process.exit(1);
}
if (!/^[a-f0-9]{32}$/i.test(process.env.CLOUDFLARE_ACCOUNT_ID ?? "")) {
  console.error("CLOUDFLARE_ACCOUNT_ID must be a 32-character hex account id");
  process.exit(1);
}

// Question specs live in schema.mjs so aptu.dev imports the same definitions.
const modelDescription = "Optional model override: clef or clef-flash; default clef.";

const inputSchema = z.object({
  state: z
    .union([z.record(z.string(), z.unknown()), z.array(z.unknown()), z.string()])
    .describe(
      "Application state the questions judge, as a JSON object or array; not a serialized JSON string.",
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
    .describe("Optional per-request timeout cap in ms (max 60000)."),
  model: z
    .string()
    .min(1)
    .optional()
    .describe(modelDescription),
  images: z
    .record(z.string().min(1), z.string().min(1))
    .optional()
    .describe(
      'Optional map of asset name to local PNG/JPEG file path (256-1568 px, max 16 MiB, at most 4 images per request); each entry must be referenced as <name> in a noul or choice instruction, and score questions cannot reference images. Path must be accessible from the server filesystem.',
    ),
});

const outputSchema = z.object({
  answers: z
    .record(z.string(), z.unknown())
    .optional()
    .describe(
      'Map of name to typed answer: noul -> {type: "noul", noul: number}; choice -> winning option name; score -> {type: "score", score, confidence, legend, probabilities}.',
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
function stripProtoKeys(value) {
  if (Array.isArray(value)) return value.map(stripProtoKeys);
  if (value && typeof value === "object") {
    const out = {};
    for (const key of Object.keys(value)) {
      if (key !== "__proto__") out[key] = stripProtoKeys(value[key]);
    }
    return out;
  }
  return value;
}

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
  const cleanState = stripProtoKeys(state);
  const cleanQuestions = stripProtoKeys(questions);
  const cleanImages = stripProtoKeys(images);
  // Pre-dispatch validation: each check returns an error message string or
  // null; the first non-null message takes the single fallback return path
  // below. Images are validated before any request (each entry must be
  // referenced by a noul/choice question as <name>, PNG/JPEG magic bytes,
  // 256-1568 px per side, 16 MiB cap), then loaded and base64-encoded into
  // encodedImages as a side effect of its check.
  let encodedImages;
  let validationError = null;
  const checks = [
    () => {
      try {
        validateImages(cleanQuestions, cleanImages);
        return null;
      } catch (err) {
        return err && err.message ? err.message : "images validation failed";
      }
    },
    () => {
      try {
        encodedImages = loadImagesFromPaths(cleanImages);
        return null;
      } catch (err) {
        return err && err.message ? err.message : "image loading failed";
      }
    },
    // Specs are validated exactly once per call here, so every malformed spec
    // returns the same fix-hint fallback and no request is sent.
    () => validateQuestions(cleanQuestions),
    // The clef request schema rejects criteria keys on noul questions
    // (HTTP 422 server-side), so reject here, before any request, with a fix
    // hint naming the offending question.
    () => validateNoulCriteria(cleanQuestions),
    // Serialize once and measure UTF-8 bytes (Buffer.byteLength), not UTF-16
    // code units, so non-ASCII payloads cannot slip past the cap.
    () => {
      const serialized = JSON.stringify({ state: cleanState, questions: cleanQuestions });
      return Buffer.byteLength(serialized, "utf8") > MAX_PAYLOAD_BYTES
        ? "payload exceeds 256 KiB limit"
        : null;
    },
  ];
  for (const check of checks) {
    const message = check();
    if (message !== null) {
      validationError = message;
      break;
    }
  }
  if (validationError !== null) {
    const result = fallbackEnvelope(validationError);
    emitDiagnostics(result);
    return result;
  }
  const result = await clefDispatch(
    { state: cleanState, questions: cleanQuestions, images: encodedImages, timeout_ms, model },
    ctx,
  );
  emitDiagnostics(result);
  return result;
}

// Clef path: flat {state, questions} body via clefJudge. Any failure lands in
// the fallback envelope.
async function clefDispatch(args, ctx) {
  try {
    const payload = await clefJudge({
      state: args.state,
      questions: args.questions,
      images: args.images,
      model: args.model,
      timeout_ms: args.timeout_ms,
      signal: ctx?.signal,
    });
    return envelope(payload);
  } catch (err) {
    return fallbackFrom(err, "clef request failed");
  }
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
        "Ask the configured decision model typed questions (noul yes/no, choice, score) about JSON application state in one request. Returns {answers, model, usage} or {fallback: true, error} and never blocks; pass state as an object or array, not a string.",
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
  // Static, version-stamped decision-pattern prompts; resolution never
  // executes code beyond the pure text builders in prompts.mjs.
  for (const def of REGISTERED_PROMPTS) {
    server.registerPrompt(
      def.name,
      { title: def.title, description: def.description, argsSchema: def.argsSchema },
      (args) => def.build(args),
    );
  }
  return server;
}

// serveStdio owns per-connection factory instantiation and MCP era
// negotiation (protocolVersion), including the modern-only server/discover
// handler; legacy-pinned clients keep working (default legacy mode: serve).
await serveStdio(() => buildServer());
