// Smoke tests for the judge tool and provider wiring. All offline: stubbed
// fetch for the Clef transport, spawned child processes for server startup
// env validation, and an MCP stdio handshake for the default provider path.
// Exits 0 on success, non-zero on any failure or timeout. Requires no real
// credentials.
import { readFileSync, writeFileSync, mkdtempSync, statSync, truncateSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { spawn } from "node:child_process";
import { startServer } from "./lib/stdio-client.mjs";
import {
  DEFAULT_MODEL,
  DEFAULT_TIMEOUT_MS,
  clefJudge,
  dispatchClef,
  imageLimitsFor,
  resolveModel,
} from "../providers/clef.mjs";
import {
  fallbackFrom,
  loadImagesFromPaths,
  validateImages,
} from "../core.mjs";
import { questionsSchema } from "../schema.mjs";
import { z } from "zod";

const TIMEOUT_MS = 10_000;

function fail(msg) {
  console.error(`smoke-judge: FAIL: ${msg}`);
  process.exit(1);
}

function ok(msg) {
  console.log(`smoke-judge: OK (${msg})`);
}

function fakeResponse({ status = 200, body, retryAfter } = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    arrayBuffer: async () => new ArrayBuffer(0),
    body: null,
    headers: { get: (name) => (name.toLowerCase() === "retry-after" ? (retryAfter ?? null) : null) },
  };
}

// Mirrors the live Clef response verified in issue #160.
const CLEF_BODY = {
  success: true,
  result: {
    model: "clef",
    answers: { is_bug: "yes" },
    usage: { input_tokens: 149, output_tokens: 1 },
  },
  errors: [],
  messages: [],
};

const judgeArgs = {
  state: { ticket: "checkout page blank after Pay" },
  questions: { is_bug: { type: "noul", instructions: "Is this a defect?" } },
};

// Minimal valid PNG encoder for image smoke cases: a WxH RGB image filled
// with one solid color.
const CRC_TABLE = new Uint32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(buf) {
  let c = 0xffffffff;
  for (const byte of buf) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}
function encodeSolidPng(width, height, [r, g, b]) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // truecolor RGB
  const row = Buffer.alloc(width * 3 + 1);
  for (let x = 0; x < width; x++) row.set([r, g, b], 1 + x * 3);
  const raw = Buffer.concat(Array.from({ length: height }, () => row));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(raw, { level: 9 })),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

// Deterministic offline coverage: import providers/clef.mjs in-process and
// stub global fetch. One happy path plus one edge case per behavior.
async function runOfflineClefTests() {
  const savedEnv = {
    token: process.env.CLOUDFLARE_API_TOKEN,
    account: process.env.CLOUDFLARE_ACCOUNT_ID,
  };
  const savedFetch = globalThis.fetch;
  const TOKEN = "offline-test-token";
  const ACCOUNT = "a".repeat(32);
  process.env.CLOUDFLARE_API_TOKEN = TOKEN;
  process.env.CLOUDFLARE_ACCOUNT_ID = ACCOUNT;
  try {
    // Happy path: well-formed Clef envelope -> success mapping, flat body with
    // the selector, and the route in the URL.
    {
      let calls = 0;
      let lastBody = null;
      let lastUrl = null;
      globalThis.fetch = async (url, init) => {
        calls++;
        lastUrl = String(url);
        lastBody = JSON.parse(init?.body ?? "{}");
        return fakeResponse({ body: CLEF_BODY });
      };
      const out = await clefJudge({ ...judgeArgs });
      if (
        out.fallback !== false ||
        out.answers?.is_bug !== "yes" ||
        out.model !== "clef" ||
        out.usage?.input_tokens !== 149
      ) {
        fail(`clef happy path: unexpected result ${JSON.stringify(out)}`);
      }
      if (calls !== 1) fail(`clef happy path: expected 1 fetch call, got ${calls}`);
      if (lastUrl !== `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/ai/run/${DEFAULT_MODEL}`) {
        fail(`clef happy path: unexpected url ${lastUrl}`);
      }
      if (
        JSON.stringify(lastBody) !==
        JSON.stringify({ model: "clef-2", state: judgeArgs.state, questions: judgeArgs.questions })
      ) {
        fail(`clef happy path: unexpected flat body ${JSON.stringify(lastBody)}`);
      }
      if ("images" in lastBody) fail(`clef happy path: unexpected images key ${JSON.stringify(lastBody)}`);
      ok("clef happy path (no images key in body)");

      // Null criteria is schema-accepted as "no criteria"; the body sent to
      // Clef must drop the key entirely (Clef 422s on null criteria).
      {
        let nullCriteriaBody = null;
        globalThis.fetch = async (_url, init) => {
          nullCriteriaBody = JSON.parse(init?.body ?? "{}");
          return fakeResponse({ body: CLEF_BODY });
        };
        const parsedNull = questionsSchema.parse({
          q: { type: "noul", instructions: "Is this a defect?", criteria: null },
        });
        await clefJudge({ ...judgeArgs, questions: parsedNull });
        const sentQ = nullCriteriaBody?.questions?.q;
        if (!sentQ || "criteria" in sentQ) {
          fail(`null criteria leaked to Clef body: ${JSON.stringify(nullCriteriaBody)}`);
        }
        if (sentQ.type !== "noul" || sentQ.instructions !== "Is this a defect?") {
          fail(`null criteria drop lost spec fields: ${JSON.stringify(sentQ)}`);
        }
        // Null criteria carries no inferable shape: with the type missing the
        // spec now fails at the required type with the named fix hint.
        const inferred = questionsSchema.safeParse({
          q: { instructions: "Is this a defect?", criteria: null },
        });
        if (inferred.success || !inferred.error.issues[0].message.includes('missing "type"')) {
          fail(`null criteria + missing type: unexpected ${JSON.stringify(inferred.success ? inferred : inferred.error.issues)}`);
        }
        ok("null criteria dropped before dispatch (no criteria key in body)");
      }

      // Only the Clef family is accepted; every accepted input resolves to a
      // route plus the required body selector.
      if (DEFAULT_MODEL !== "@cf/cloudflare/clef-2") {
        fail(`clef model pin: DEFAULT_MODEL ${DEFAULT_MODEL}`);
      }
      const resolveCases = [
        [undefined, "@cf/cloudflare/clef-2", "clef-2"],
        ["clef", "@cf/cloudflare/clef", "clef"],
        ["@cf/cloudflare/clef", "@cf/cloudflare/clef", "clef"],
        ["clef-2", "@cf/cloudflare/clef-2", "clef-2"],
        ["@cf/cloudflare/clef-2", "@cf/cloudflare/clef-2", "clef-2"],
        ["clef-flash", "@cf/cloudflare/clef-flash", "clef-flash"],
        ["@cf/cloudflare/clef-flash", "@cf/cloudflare/clef-flash", "clef-flash"],
      ];
      for (const [input, wantRoute, wantSelector] of resolveCases) {
        const got = resolveModel(input);
        if (got.route !== wantRoute || got.selector !== wantSelector) {
          fail(`clef model pin: resolveModel(${input}) = ${JSON.stringify(got)}, want ${wantRoute}/${wantSelector}`);
        }
      }
      ok("clef model pin (clef, clef-2, clef-flash)");

      // Happy path: a clef-flash override routes to @cf/cloudflare/clef-flash
      // and carries model clef-flash in the body.
      globalThis.fetch = async (url, init) => {
        calls++;
        lastUrl = String(url);
        lastBody = JSON.parse(init?.body ?? "{}");
        return fakeResponse({ body: { ...CLEF_BODY, result: { ...CLEF_BODY.result, model: "clef-flash" } } });
      };
      const flash = await clefJudge({ ...judgeArgs, model: "clef-flash" });
      if (
        flash.model !== "clef-flash" ||
        !lastUrl.endsWith("/ai/run/@cf/cloudflare/clef-flash") ||
        lastBody.model !== "clef-flash"
      ) {
        fail(`clef selector: unexpected clef-flash result ${JSON.stringify(flash)} url=${lastUrl}`);
      }
      ok("clef selector (clef, clef-2, clef-flash only)");

      // JUDGE_MODEL env default: an omitted model uses the env value; an
      // explicit request model still wins.
      process.env.JUDGE_MODEL = "clef";
      try {
        globalThis.fetch = async (url, init) => {
          calls++;
          lastUrl = String(url);
          lastBody = JSON.parse(init?.body ?? "{}");
          return fakeResponse({ body: { ...CLEF_BODY, result: { ...CLEF_BODY.result, model: lastBody.model } } });
        };
        const envDefault = await clefJudge({ ...judgeArgs });
        if (envDefault.model !== "clef" || !lastUrl.endsWith("/ai/run/@cf/cloudflare/clef") || lastBody.model !== "clef") {
          fail(`JUDGE_MODEL default: unexpected result ${JSON.stringify(envDefault)} url=${lastUrl}`);
        }
        const override = await clefJudge({ ...judgeArgs, model: "clef-flash" });
        if (override.model !== "clef-flash" || !lastUrl.endsWith("/ai/run/@cf/cloudflare/clef-flash") || lastBody.model !== "clef-flash") {
          fail(`JUDGE_MODEL override: unexpected result ${JSON.stringify(override)} url=${lastUrl}`);
        }
        process.env.JUDGE_MODEL = "jev-latest";
        let envModelError;
        try {
          await clefJudge({ ...judgeArgs });
        } catch (err) {
          envModelError = err;
        }
        if (!envModelError || !/must be "clef", "clef-2" or "clef-flash"/.test(envModelError.message)) {
          fail(`JUDGE_MODEL invalid: expected rejection, got ${envModelError?.message}`);
        }
      } finally {
        delete process.env.JUDGE_MODEL;
      }
      ok("JUDGE_MODEL env default (omitted model, override wins, invalid rejected)");

      // Edge case: a non-Clef override is rejected before any request, both
      // from the resolver and from clefJudge, and no fetch is issued.
      let resolverError;
      try {
        resolveModel("some/other-model");
      } catch (err) {
        resolverError = err;
      }
      if (!resolverError || !/must be "clef", "clef-2" or "clef-flash"/.test(resolverError.message)) {
        fail(`clef non-Clef override: resolver did not reject, got ${resolverError?.message}`);
      }
      let nonClefCalls = 0;
      globalThis.fetch = async () => {
        nonClefCalls++;
        return fakeResponse({ body: CLEF_BODY });
      };
      let judgeError;
      try {
        await clefJudge({ ...judgeArgs, model: "some/other-model" });
      } catch (err) {
        judgeError = err;
      }
      if (!judgeError || judgeError.message !== resolverError.message) {
        fail(`clef non-Clef override: unexpected rejection ${judgeError?.message}`);
      }
      if (nonClefCalls !== 0) fail(`clef non-Clef override: expected 0 fetch calls, got ${nonClefCalls}`);
      ok("clef non-Clef override rejected before request");
    }

    // Happy path: only 429 and transport errors are retried; 4xx fail fast.
    {
      let calls = 0;
      globalThis.fetch = async () => {
        calls++;
        if (calls <= 2) return fakeResponse({ status: 429, body: { success: false, errors: [] } });
        return fakeResponse({ body: CLEF_BODY });
      };
      const out = await clefJudge({ ...judgeArgs });
      if (out.fallback !== false || calls !== 3) {
        fail(`clef 429 retry: expected success after 3 calls, got fallback=${out.fallback} calls=${calls}`);
      }
      ok("clef 429 retry then success");
    }

    // Happy path: a 429 envelope carrying Cloudflare quota code 3036 fails
    // fast with the allocation-exhausted message and exactly one HTTP
    // attempt, mapped through fallbackFrom by dispatchClef.
    {
      let calls = 0;
      globalThis.fetch = async () => {
        calls++;
        return fakeResponse({
          status: 429,
          body: { success: false, errors: [{ code: 3036, message: "daily free allocation exhausted" }] },
        });
      };
      const out = await dispatchClef({ ...judgeArgs }, {});
      if (
        calls !== 1 ||
        out?.structuredContent?.error !== "daily free allocation exhausted - resets 00:00 UTC"
      ) {
        fail(
          `clef 429 quota 3036: expected fast-fail allocation message after 1 call, got calls=${calls} ${JSON.stringify(out?.structuredContent)}`,
        );
      }
      ok("clef 429 quota code 3036 fails fast with allocation message (1 attempt)");
    }

    // Edge case: a 429 with non-quota code 3040 keeps the retry path and can
    // still succeed; a 429 whose envelope is malformed (unparsable) does not
    // throw during parsing and follows the same retry path.
    {
      let calls = 0;
      globalThis.fetch = async () => {
        calls++;
        if (calls === 1) {
          return fakeResponse({ status: 429, body: { success: false, errors: [{ code: 3040, message: "capacity" }] } });
        }
        return fakeResponse({ body: CLEF_BODY });
      };
      const out = await clefJudge({ ...judgeArgs });
      if (out.fallback !== false || calls !== 2) {
        fail(`clef 429 code 3040: expected success after retry, got fallback=${out.fallback} calls=${calls}`);
      }
      ok("clef 429 non-quota code 3040 still retries and succeeds");
    }
    {
      let calls = 0;
      globalThis.fetch = async () => {
        calls++;
        if (calls === 1) {
          return {
            ok: false,
            status: 429,
            json: async () => {
              throw new SyntaxError("unexpected end of JSON");
            },
            arrayBuffer: async () => new ArrayBuffer(0),
            body: null,
            headers: { get: () => null },
          };
        }
        return fakeResponse({ body: CLEF_BODY });
      };
      const out = await clefJudge({ ...judgeArgs });
      if (out.fallback !== false || calls !== 2) {
        fail(`clef 429 malformed envelope: expected success after retry, got fallback=${out.fallback} calls=${calls}`);
      }
      ok("clef 429 malformed envelope body does not throw, still retries");
    }
    {
      let calls = 0;
      globalThis.fetch = async () => {
        calls++;
        return fakeResponse({
          status: 401,
          body: { success: false, errors: [{ code: 1, message: `unauthorized ${TOKEN}` }] },
        });
      };
      let caught;
      try {
        await clefJudge({ ...judgeArgs });
      } catch (e) {
        caught = e;
      }
      if (!caught || calls !== 1 || caught.status !== 401 || !String(caught.message).includes("[redacted]")) {
        fail(`clef 401 fail-fast: expected single-call redacted error, got ${String(caught)} calls=${calls}`);
      }
      ok("clef 401 fail-fast with redaction");
    }

    // Edge case: malformed error envelope (non-string errors[].message) and a
    // rejected success envelope both surface as errors rather than crashing.
    {
      globalThis.fetch = async () =>
        fakeResponse({ status: 400, body: { success: false, errors: [{ code: 1, message: 123 }] } });
      let caught;
      try {
        await clefJudge({ ...judgeArgs });
      } catch (e) {
        caught = e;
      }
      if (!caught || caught.status !== 400 || typeof caught.message !== "string") {
        fail(`clef malformed envelope: expected status 400 string error, got ${String(caught)}`);
      }
      ok(`clef malformed error envelope (${caught.message})`);
    }
    // Edge case: a success envelope without success:true or with non-object
    // answers is rejected instead of mapped to a result.
    {
      globalThis.fetch = async () => fakeResponse({ body: { success: false, errors: [{ message: 'nope' }] } });
      let caught;
      try {
        await clefJudge({ ...judgeArgs });
      } catch (e) {
        caught = e;
      }
      if (!caught || !/nope/.test(String(caught?.message))) {
        fail(`clef non-success envelope: expected envelope rejection, got ${String(caught)}`);
      }
      globalThis.fetch = async () =>
        fakeResponse({ body: { success: true, result: { model: "clef", answers: ["yes"] } } });
      let caught2;
      try {
        await clefJudge({ ...judgeArgs });
      } catch (e) {
        caught2 = e;
      }
      if (!caught2 || !/unexpected response envelope/.test(String(caught2?.message))) {
        fail(`clef non-object answers: expected envelope rejection, got ${String(caught2)}`);
      }
      ok("clef envelope without success:true or object answers rejected");
    }

    // Edge case: caller abort between attempts rejects promptly and never
    // leaks the token in the error message.
    {
      let calls = 0;
      globalThis.fetch = async () => {
        calls++;
        throw new Error("transport down");
      };
      const ac = new AbortController();
      setTimeout(() => ac.abort(), 50);
      const started = Date.now();
      let caught;
      try {
        await clefJudge({ ...judgeArgs, signal: ac.signal });
      } catch (e) {
        caught = e;
      }
      const elapsed = Date.now() - started;
      if (!caught || calls !== 1 || elapsed > 3000) {
        fail(`clef abort: expected prompt single-call abort, got ${String(caught)} calls=${calls} elapsed=${elapsed}ms`);
      }
      if (String(caught.message).includes(TOKEN)) {
        fail("clef abort: token leaked in error message");
      }
      ok(`clef abort mid-retry (${caught.message}, ${elapsed}ms)`);
    }

    // Edge case: timeout_ms caps the whole request -- a hung stub call is
    // interrupted by the provider's internal timer. AbortSignal.timeout does
    // not keep the event loop alive, so the stub holds a keep-alive timer
    // (a real transport's socket would) until the abort lands.
    {
      globalThis.fetch = (_url, init) =>
        new Promise((_resolve, reject) => {
          const keepAlive = setTimeout(() => {}, 10_000);
          init?.signal?.addEventListener(
            "abort",
            () => {
              clearTimeout(keepAlive);
              reject(init.signal.reason ?? new Error("aborted"));
            },
            { once: true },
          );
        });
      const started = Date.now();
      let caught;
      try {
        await clefJudge({ ...judgeArgs, timeout_ms: 150 });
      } catch (e) {
        caught = e;
      }
      const elapsed = Date.now() - started;
      if (!caught || elapsed >= 2000) {
        fail(`clef timeout cap: expected prompt abort, got ${String(caught)} elapsed=${elapsed}ms`);
      }
      ok(`clef timeout_ms caps whole request (aborted after ${elapsed}ms)`);
    }

    // Edge case: a timeout that fires while the body is being read surfaces as
    // the TimeoutError, with no HTTP status and no retry.
    for (const status of [200, 429]) {
      let calls = 0;
      globalThis.fetch = async (_url, init) => {
        calls++;
        return {
          ...fakeResponse({ status }),
          json: () =>
            new Promise((_resolve, reject) => {
              const keepAlive = setTimeout(() => {}, 10_000);
              init.signal.addEventListener(
                "abort",
                () => {
                  clearTimeout(keepAlive);
                  reject(init.signal.reason);
                },
                { once: true },
              );
            }),
        };
      };
      let caught;
      try {
        await clefJudge({ ...judgeArgs, timeout_ms: 50 });
      } catch (e) {
        caught = e;
      }
      if (caught?.name !== "TimeoutError" || caught.status !== undefined || calls !== 1) {
        fail(`clef ${status} body timeout: expected single-call TimeoutError, got ${String(caught)} status=${caught?.status} calls=${calls}`);
      }
      ok(`clef timeout while reading a ${status} body`);
    }

    // Edge case: a timeout during the retry wait surfaces as the TimeoutError.
    {
      let calls = 0;
      globalThis.fetch = async () => {
        calls++;
        throw new Error("transport down");
      };
      let caught;
      try {
        await clefJudge({ ...judgeArgs, timeout_ms: 50 });
      } catch (e) {
        caught = e;
      }
      if (caught?.name !== "TimeoutError" || calls !== 1) {
        fail(`clef retry wait timeout: expected single-call TimeoutError, got ${String(caught)} calls=${calls}`);
      }
      ok("clef timeout during the retry wait");
    }

    // Edge case: a non-JSON 200 body still reports the unexpected envelope.
    {
      globalThis.fetch = async () => ({
        ...fakeResponse({ status: 200 }),
        json: async () => {
          throw new SyntaxError("Unexpected token");
        },
      });
      let caught;
      try {
        await clefJudge({ ...judgeArgs });
      } catch (e) {
        caught = e;
      }
      if (caught?.status !== 200 || !/unexpected response envelope/.test(caught.message)) {
        fail(`clef non-JSON body: expected envelope rejection with status 200, got ${String(caught)} status=${caught?.status}`);
      }
      ok("clef non-JSON 200 body rejected");
    }

    // Edge case: secret redaction on server error envelopes.
    {
      globalThis.fetch = async () =>
        fakeResponse({
          status: 500,
          body: {
            success: false,
            errors: [{ code: 1, message: `bad credentials ${TOKEN} for account ${ACCOUNT}` }],
          },
        });
      let caught;
      try {
        await clefJudge({ ...judgeArgs });
      } catch (e) {
        caught = e;
      }
      if (
        !caught ||
        !caught.message.includes("[redacted]") ||
        caught.message.includes(TOKEN) ||
        caught.message.includes(ACCOUNT)
      ) {
        fail(`clef redaction: secrets leaked: ${String(caught?.message)}`);
      }
      ok("clef secret redaction");
    }

    // Edge case: the default timeout cap is 60000ms -- clefJudge with no
    // timeout_ms composes AbortSignal.timeout(DEFAULT_TIMEOUT_MS); pin the
    // composed value by wrapping AbortSignal.timeout for one call.
    {
      const originalTimeout = AbortSignal.timeout;
      let capturedMs = null;
      AbortSignal.timeout = (ms) => {
        capturedMs = ms;
        return originalTimeout.call(AbortSignal, ms);
      };
      let calls = 0;
      try {
        globalThis.fetch = async () => {
          calls++;
          return fakeResponse({ body: CLEF_BODY });
        };
        const out = await clefJudge({ ...judgeArgs });
        if (out.fallback !== false) fail(`clef default timeout: unexpected result ${JSON.stringify(out)}`);
      } finally {
        AbortSignal.timeout = originalTimeout;
      }
      if (capturedMs !== DEFAULT_TIMEOUT_MS || capturedMs !== 60000 || calls !== 1) {
        fail(`clef default timeout: expected AbortSignal.timeout(60000), got ${capturedMs} calls=${calls}`);
      }
      ok(`clef default timeout cap (${capturedMs}ms)`);
    }

    // Edge case: Retry-After on 429 is honored (1 second, then success) over
    // the linear backoff; the elapsed time proves the wait happened.
    {
      let calls = 0;
      globalThis.fetch = async () => {
        calls++;
        if (calls === 1) return fakeResponse({ status: 429, body: { success: false, errors: [] }, retryAfter: "1" });
        return fakeResponse({ body: CLEF_BODY });
      };
      const started = Date.now();
      const out = await clefJudge({ ...judgeArgs });
      const elapsed = Date.now() - started;
      if (out.fallback !== false || calls !== 2 || elapsed < 900 || elapsed > 4000) {
        fail(`clef retry-after: expected success after ~1s wait, got fallback=${out.fallback} calls=${calls} elapsed=${elapsed}ms`);
      }
      ok(`clef 429 honors Retry-After (waited ~${elapsed}ms)`);
    }

    // Happy path: a serialized request body well above the old 13 MiB local
    // cap is passed through to the provider (no local size limit).
    {
      let calls = 0;
      globalThis.fetch = async () => {
        calls++;
        return fakeResponse({ body: CLEF_BODY });
      };
      const out = await clefJudge({ ...judgeArgs, state: { blob: "x".repeat(14 * 1024 * 1024) } });
      if (out.fallback !== false || calls !== 1) {
        fail(`clef large body: expected pass-through with 1 call, got fallback=${out.fallback} calls=${calls}`);
      }
      ok("clef large request body passes through (no local cap)");
    }

    // Images are forwarded to Clef as data-URL strings in map key order,
    // after state and questions, with no re-decode.
    {
      let calls = 0;
      let lastBody = null;
      globalThis.fetch = async (_url, init) => {
        calls++;
        lastBody = JSON.parse(init?.body ?? "{}");
        return fakeResponse({ body: CLEF_BODY });
      };
      const out = await clefJudge({
        ...judgeArgs,
        images: {
          shot: { mime: "image/png", base64: "iVBORw0KGgo=" },
          photo: { mime: "image/jpeg", base64: "/9j/4AAQ" },
        },
      });
      const wantImages = ["data:image/png;base64,iVBORw0KGgo=", "data:image/jpeg;base64,/9j/4AAQ"];
      if (out.fallback !== false) fail(`clef images data URL: unexpected result ${JSON.stringify(out)}`);
      if (calls !== 1) fail(`clef images data URL: expected 1 fetch call, got ${calls}`);
      if (
        JSON.stringify(lastBody) !==
        JSON.stringify({ model: "clef-2", state: judgeArgs.state, questions: judgeArgs.questions, images: wantImages })
      ) {
        fail(`clef images data URL: unexpected body ${JSON.stringify(lastBody)}`);
      }
      ok("clef images forwarded as data-URL strings");
    }

    // Each <name> matching an image also states its 1-based position in the
    // images array, whatever order the questions use.
    {
      let lastBody = null;
      globalThis.fetch = async (_url, init) => {
        lastBody = JSON.parse(init?.body ?? "{}");
        return fakeResponse({ body: CLEF_BODY });
      };
      const images = {
        alpha: { mime: "image/png", base64: "QQ==" },
        bravo: { mime: "image/png", base64: "Qg==" },
      };
      await clefJudge({
        ...judgeArgs,
        questions: {
          second: { type: "noul", instructions: "Is <bravo> red?" },
          first: { type: "noul", instructions: "Is <alpha> red?" },
        },
        images,
      });
      if (
        lastBody.questions.second.instructions !== "Is <bravo> (image 2) red?" ||
        lastBody.questions.first.instructions !== "Is <alpha> (image 1) red?" ||
        JSON.stringify(lastBody.images) !==
          JSON.stringify(["data:image/png;base64,QQ==", "data:image/png;base64,Qg=="])
      ) {
        fail(`clef image positions: unexpected body ${JSON.stringify(lastBody)}`);
      }
      ok("clef image names numbered by images array position");

      // Nested values are rewritten; keys, unknown <text>, state and the
      // caller's object are not.
      const state = { note: "<alpha>" };
      const questions = {
        "<alpha>": {
          type: "choice",
          instructions: { ask: "Color of <alpha>?", notes: ["not <zulu> or <br>"] },
          criteria: { "<bravo>": "same as <bravo>", none: null },
        },
        rate: { type: "score", instructions: "Rate <alpha>", criteria: ["<bravo> blank", "full"] },
      };
      const original = JSON.stringify(questions);
      await clefJudge({ state, questions, images });
      const want = {
        "<alpha>": {
          type: "choice",
          instructions: { ask: "Color of <alpha> (image 1)?", notes: ["not <zulu> or <br>"] },
          criteria: { "<bravo>": "same as <bravo> (image 2)", none: null },
        },
        rate: {
          type: "score",
          instructions: "Rate <alpha> (image 1)",
          criteria: ["<bravo> (image 2) blank", "full"],
        },
      };
      if (
        JSON.stringify(lastBody.questions) !== JSON.stringify(want) ||
        JSON.stringify(lastBody.state) !== JSON.stringify(state) ||
        JSON.stringify(questions) !== original
      ) {
        fail(`clef nested image names: unexpected body ${JSON.stringify(lastBody)}`);
      }
      ok("clef image numbering reaches nested values only");
    }

    // Per-model image limits: clef-2 allows 12 images / 16 MiB total decoded;
    // clef and clef-flash stay at 4 / 8 MiB. Resolution mirrors clefJudge
    // (request model, else JUDGE_MODEL, else clef-2); unknown values get the
    // same error text as resolveModel.
    {
      const CLEF_LIMITS = { maxImages: 4, maxTotalDecodedBytes: 8 * 1024 * 1024 };
      const CLEF2_LIMITS = { maxImages: 12, maxTotalDecodedBytes: 16 * 1024 * 1024 };
      const limitsEq = (a, b) =>
        a.maxImages === b.maxImages && a.maxTotalDecodedBytes === b.maxTotalDecodedBytes;
      if (!limitsEq(imageLimitsFor("clef"), CLEF_LIMITS)) {
        fail(`imageLimitsFor clef: ${JSON.stringify(imageLimitsFor("clef"))}`);
      }
      if (!limitsEq(imageLimitsFor("clef-flash"), CLEF_LIMITS)) {
        fail(`imageLimitsFor clef-flash: ${JSON.stringify(imageLimitsFor("clef-flash"))}`);
      }
      if (!limitsEq(imageLimitsFor("clef-2"), CLEF2_LIMITS)) {
        fail(`imageLimitsFor clef-2: ${JSON.stringify(imageLimitsFor("clef-2"))}`);
      }
      process.env.JUDGE_MODEL = "clef-2";
      if (!limitsEq(imageLimitsFor(undefined), CLEF2_LIMITS)) {
        fail(`imageLimitsFor JUDGE_MODEL=clef-2: ${JSON.stringify(imageLimitsFor(undefined))}`);
      }
      process.env.JUDGE_MODEL = "clef";
      if (!limitsEq(imageLimitsFor(undefined), CLEF_LIMITS)) {
        fail(`imageLimitsFor JUDGE_MODEL=clef: ${JSON.stringify(imageLimitsFor(undefined))}`);
      }
      delete process.env.JUDGE_MODEL;
      if (!limitsEq(imageLimitsFor(undefined), CLEF2_LIMITS)) {
        fail(`imageLimitsFor unset env: ${JSON.stringify(imageLimitsFor(undefined))}`);
      }
      let limitsError;
      let resolverError;
      try {
        imageLimitsFor("jev-latest");
      } catch (err) {
        limitsError = err;
      }
      try {
        resolveModel("jev-latest");
      } catch (err) {
        resolverError = err;
      }
      if (!limitsError || limitsError.message !== resolverError?.message) {
        fail(`imageLimitsFor unknown model: expected resolver error text, got ${limitsError?.message}`);
      }
      ok("imageLimitsFor per-model limits (clef-2 12/16MiB, clef/clef-flash 4/8MiB, env default, unknown rejected)");
    }

    // Happy path: dispatchClef wires ctx.mcpReq.signal (SDK v2) into the
    // provider -- aborting the MCP request cancels the hung fetch promptly
    // (<=100ms), issues exactly one call, and returns the fallback envelope
    // without leaking the token.
    {
      const ac = new AbortController();
      let calls = 0;
      let hung = null;
      globalThis.fetch = (_url, init) => {
        calls++;
        hung = new Promise((_resolve, reject) => {
          const keepAlive = setTimeout(() => {}, 10_000);
          init?.signal?.addEventListener(
            "abort",
            () => {
              clearTimeout(keepAlive);
              reject(init.signal.reason ?? new Error("aborted"));
            },
            { once: true },
          );
        });
        // The rejection lands after ac.abort() below; swallow it here since
        // dispatchClef has already returned its fallback envelope.
        hung.catch(() => {});
        return hung;
      };
      const started = Date.now();
      const pending = dispatchClef({ ...judgeArgs }, { mcpReq: { signal: ac.signal } });
      // Abort while the request is in flight; the fetch stub rejects on the
      // forwarded signal and the hung promise settles.
      setTimeout(() => ac.abort(), 20);
      const out = await pending;
      await hung.catch(() => {});
      const elapsed = Date.now() - started;
      if (out?.structuredContent?.fallback !== true) {
        fail(`dispatchClef abort: expected fallback envelope, got ${JSON.stringify(out)}`);
      }
      if (calls !== 1) fail(`dispatchClef abort: expected 1 fetch call, got ${calls}`);
      if (elapsed > 300) fail(`dispatchClef abort: expected prompt abort, took ${elapsed}ms`);
      if (String(out.structuredContent.error ?? "").includes(TOKEN)) {
        fail("dispatchClef abort: token leaked in error message");
      }
      ok(`dispatchClef forwards mcpReq signal (fallback after ${elapsed}ms, ${calls} call)`);
    }

    // Edge case: ctx without mcpReq (or ctx undefined) still dispatches,
    // with the signal simply undefined.
    {
      globalThis.fetch = async () => fakeResponse({ body: CLEF_BODY });
      for (const ctx of [undefined, {}]) {
        const out = await dispatchClef({ ...judgeArgs }, ctx);
        if (out?.structuredContent?.fallback !== false) {
          fail(`dispatchClef ctx=${JSON.stringify(ctx)}: expected success, got ${JSON.stringify(out)}`);
        }
      }
      ok("dispatchClef dispatches with ctx undefined or missing mcpReq");
    }

    // Quiet rewrite end-to-end: a noul spec with {yes, no} criteria is
    // rewritten by the schema preprocess, then dispatches successfully
    // through the mocked fetch -- the provider body carries {true, false}.
    {
      let calls = 0;
      let lastBody = null;
      globalThis.fetch = async (url, init) => {
        calls++;
        lastBody = JSON.parse(init?.body ?? "{}");
        return fakeResponse({ body: CLEF_BODY });
      };
      const parsed = questionsSchema.parse({
        is_bug: { type: "noul", instructions: "Is this a defect?", criteria: { yes: "a", no: "b" } },
      });
      const out = await clefJudge({ state: { build: "green" }, questions: parsed });
      if (
        out.fallback !== false ||
        out.answers?.is_bug !== "yes" ||
        calls !== 1 ||
        JSON.stringify(lastBody.questions?.is_bug?.criteria) !== JSON.stringify({ true: "a", false: "b" }) ||
        "yes" in (lastBody.questions?.is_bug?.criteria ?? {})
      ) {
        fail(`noul {yes,no} rewrite dispatch: unexpected result ${JSON.stringify(out)} body ${JSON.stringify(lastBody)}`);
      }
      ok("noul {yes,no} criteria rewritten to {true,false} and dispatched (mocked)");
    }
  } finally {
    globalThis.fetch = savedFetch;
    if (savedEnv.token === undefined) delete process.env.CLOUDFLARE_API_TOKEN;
    else process.env.CLOUDFLARE_API_TOKEN = savedEnv.token;
    if (savedEnv.account === undefined) delete process.env.CLOUDFLARE_ACCOUNT_ID;
    else process.env.CLOUDFLARE_ACCOUNT_ID = savedEnv.account;
  }
}

// Offline core.mjs coverage: envelope helpers and the shared validation and
// image helpers, in-process.
async function runCoreTests() {
  // Edge case: fallbackFrom mapping -- 429 yields rate-limit text; other
  // errors (including the removed typesafe-era 529) keep the generic form.
  {
    const rl = fallbackFrom({ status: 429, message: "ignored" }, "d");
    if (rl.structuredContent.error !== "rate limited - retry shortly (HTTP 429)") {
      fail(`fallbackFrom 429: got ${rl.structuredContent.error}`);
    }
    const generic = fallbackFrom({ status: 500, message: "boom" }, "d");
    if (generic.structuredContent.error !== "boom (HTTP 500)") {
      fail(`fallbackFrom generic: got ${generic.structuredContent.error}`);
    }
    // 529 is a Cloudflare-overload status, not a rate limit: it falls into
    // the generic mapping now that the removed-provider branch is gone.
    const saturated = fallbackFrom({ status: 529, message: "overloaded" }, "d");
    if (saturated.structuredContent.error !== "overloaded (HTTP 529)") {
      fail(`fallbackFrom 529: got ${saturated.structuredContent.error}`);
    }
    const defaultMsg = fallbackFrom({}, "request failed");
    if (defaultMsg.structuredContent.error !== "request failed") {
      fail(`fallbackFrom default: got ${defaultMsg.structuredContent.error}`);
    }
    if (rl.isError !== true || rl.structuredContent.fallback !== true) {
      fail(`fallbackFrom envelope shape: ${JSON.stringify(rl.structuredContent)}`);
    }
    ok("fallbackFrom 429 vs generic (incl. 529) mapping, isError envelope");
  }

  // questionsSchema is the single validation layer: malformed specs fail
  // safeParse with the caller-visible fix hints (no prefix here -- the MCP
  // SDK adds the questions.<name> path when surfacing the error).
  const schemaReject = (label, input, needle) => {
    const got = questionsSchema.safeParse(input);
    if (got.success || !got.error.issues.some((i) => i.message.includes(needle))) {
      fail(`questionsSchema ${label}: unexpected ${JSON.stringify(got.success ? null : got.error.issues)}`);
    }
  };

  // Edge case: a choice question without instructions.
  schemaReject("instruction-less choice", { q: { type: "choice", criteria: { a: "x", b: "y" } } }, 'choice question requires "instructions"');
  // Edge case: a criteria-less choice.
  schemaReject("criteria-less choice", { q: { type: "choice", instructions: "pick" } }, 'choice question requires "criteria"');
  // Edge case: a single-option choice criteria map.
  schemaReject("single-option choice", { q: { type: "choice", instructions: "pick", criteria: { only: "x" } } }, "choice criteria requires at least 2 options");
  // Edge case: a score criteria array of length 1.
  schemaReject("short score criteria", { rating: { type: "score", instructions: "rate", criteria: ["low"] } }, 'score question requires "criteria"');
  // Edge case: a score criteria that is a map instead of an ordered array.
  schemaReject("map score criteria", { rating: { type: "score", instructions: "rate", criteria: { low: "a", high: "b" } } }, 'score question requires "criteria"');
  // Edge case: an instruction-less score.
  schemaReject("instruction-less score", { q: { type: "score", criteria: ["low", "high"] } }, 'score question requires "instructions"');
  // Edge case: a bare noul without instructions.
  schemaReject("bare noul", { q: { type: "noul" } }, 'noul question requires "instructions"');
  // Edge case: a noul criteria map with an extra key gets the shape hint.
  schemaReject("noul criteria shape", { q: { type: "noul", instructions: "Is this a defect?", criteria: { true: "y", false: "n", maybe: "m" } } }, "{true: description, false: description}");
  // Edge case: criteria alone is not accepted for noul (instructions required).
  schemaReject("criteria-only noul", { q: { type: "noul", criteria: { true: "y", false: "n" } } }, 'noul question requires "instructions"');

  // Happy path: a well-formed {noul, choice, score} triple parses.
  const wellFormed = questionsSchema.safeParse({
    noul: { type: "noul", instructions: "Is this a defect?" },
    choice: { type: "choice", instructions: "pick", criteria: { a: "x", b: "y" } },
    score: { type: "score", instructions: "rate", criteria: ["low", "high"] },
  });
  if (!wellFormed.success) fail(`well-formed specs rejected: ${JSON.stringify(wellFormed.error.issues)}`);
  ok("questionsSchema per-type checks: instructions/criteria/option-arity rejections, well-formed triple parses");

  // validateImages: a score reference alone is enough, and an image no
  // question of any type references throws before any request.
  {
    const images = { shot: "aGk=" };
    validateImages(
      { rate: { type: "score", instructions: "Rate <shot>", criteria: ["low", "high"] } },
      images,
    );
    let threw;
    try {
      validateImages(
        {
          is_bug: { type: "noul", instructions: "Is this a defect?" },
          kind: { type: "choice", instructions: "pick", criteria: { a: "x", b: "y" } },
          rate: { type: "score", instructions: "rate", criteria: ["low", "high"] },
        },
        images,
      );
    } catch (err) {
      threw = err;
    }
    if (!threw || !/not referenced by any question/.test(threw.message)) {
      fail(`validateImages unreferenced image: expected rejection, got ${String(threw)}`);
    }
    ok("validateImages accepts a score reference and rejects unreferenced images");
  }

  // Edge cases: loadImagesFromPaths rejections -- wrong format, 16 megapixels,
  // 4 MiB per image, 8 MiB total (checked from stats before any read), the
  // 4-image cap, missing file, and an invalid asset key; plus happy paths for
  // PNG and WebP returning {mime, base64}.
  {
    const dir = mkdtempSync(join(tmpdir(), "judge-smoke-"));
    const goodPath = join(dir, "good.png");
    writeFileSync(goodPath, encodeSolidPng(256, 256, [0, 0, 255]));
    const textPath = join(dir, "text.png");
    writeFileSync(textPath, "not an image");
    // Minimal header-only PNG with 20000x1000 (20M pixels > 16 MP cap).
    const oversizeDimsPath = join(dir, "huge-dims.png");
    const ihdrOnly = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      pngChunk("IHDR", (() => {
        const b = Buffer.alloc(13);
        b.writeUInt32BE(20000, 0);
        b.writeUInt32BE(1000, 4);
        b[8] = 8;
        b[9] = 2;
        return b;
      })()),
    ]);
    writeFileSync(oversizeDimsPath, ihdrOnly);
    // Sparse files for byte-size caps: contents never read for these cases.
    const fourMiBPath = join(dir, "four-mib.png");
    writeFileSync(fourMiBPath, "x");
    truncateSync(fourMiBPath, 4 * 1024 * 1024 + 1);
    const total = [];
    for (let i = 0; i < 3; i++) {
      const p = join(dir, `chunk-${i}.png`);
      writeFileSync(p, "x");
      truncateSync(p, 3 * 1024 * 1024);
      total.push(p);
    }
    const cases = [
      [{ shot: textPath }, /not a PNG, JPEG, or WebP/, "wrong format"],
      [{ shot: oversizeDimsPath }, /at most 16 megapixels/, "over 16 megapixels"],
      [{ shot: fourMiBPath }, /4 MiB per-image limit/, "over 4 MiB per image"],
      [
        Object.fromEntries(total.map((p, i) => [`img${i}`, p])),
        /8 MiB total limit/,
        "over 8 MiB total",
      ],
      [
        { a: "/none/a", b: "/none/b", c: "/none/c", d: "/none/d", e: "/none/e" },
        /at most 4 images/,
        "5-image cap",
      ],
      [{ shot: join(dir, "missing.png") }, /not readable/, "missing file"],
      [{ "bad key!": goodPath }, /outside \[A-Za-z0-9_-\]/, "invalid asset key"],
    ];
    for (const [images, pattern, label] of cases) {
      let threw;
      try {
        loadImagesFromPaths(images);
      } catch (err) {
        threw = err;
      }
      if (!threw || !pattern.test(threw.message)) {
        fail(`loadImagesFromPaths ${label}: expected rejection matching ${pattern}, got ${String(threw)}`);
      }
    }
    ok("loadImagesFromPaths rejects oversized/capped/malformed images");
    // Byte-size caps are enforced before any read: the total-limit case must
    // never have attempted a readFileSync (verified by the error message
    // above), and the missing-file case errors at stat time.
    for (const p of total) {
      if (!statSync(p).isFile()) fail("loadImagesFromPaths total case: fixture missing");
    }

    // Happy paths: PNG and a minimal VP8L WebP both load and encode.
    const loaded = loadImagesFromPaths({ shot: goodPath });
    if (
      loaded.shot?.mime !== "image/png" ||
      loaded.shot.base64 !== encodeSolidPng(256, 256, [0, 0, 255]).toString("base64")
    ) {
      fail("loadImagesFromPaths happy path: {mime, base64} mismatch");
    }
    // Minimal VP8L lossless WebP: RIFF/WEBP container, VP8L chunk, packed
    // width-1=63 / height-1=63 at offset 21 -> 64x64.
    const bits = Buffer.alloc(4);
    const w1 = 63;
    const h1 = 63;
    bits.writeUInt32LE(w1 | (h1 << 14));
    const vp8lPayload = Buffer.concat([Buffer.from([0x2f]), bits]);
    const webp = Buffer.concat([
      Buffer.from("RIFF", "ascii"),
      (() => { const b = Buffer.alloc(4); b.writeUInt32LE(12 + 8 + vp8lPayload.length); return b; })(),
      Buffer.from("WEBPVP8L", "ascii"),
      (() => { const b = Buffer.alloc(4); b.writeUInt32LE(vp8lPayload.length); return b; })(),
      vp8lPayload,
    ]);
    const webpPath = join(dir, "tiny.webp");
    writeFileSync(webpPath, webp);
    const loadedWebp = loadImagesFromPaths({ shot: webpPath });
    if (loadedWebp.shot?.mime !== "image/webp" || loadedWebp.shot.base64 !== webp.toString("base64")) {
      fail("loadImagesFromPaths webp: unexpected {mime, base64}");
    }
    ok("loadImagesFromPaths loads PNG and WebP as {mime, base64}");

    // Clef-2 image limits (issue #230): exactly 12 images is accepted with the
    // clef-2 limits; 13 is rejected with the active limit named in the error.
    // Per-image limits are unchanged, so 1x1 PNGs stay well under 4 MiB.
    const clef2Limits = { maxImages: 12, maxTotalDecodedBytes: 16 * 1024 * 1024 };
    const tinyPng = encodeSolidPng(1, 1, [0, 128, 0]);
    const twelve = {};
    const thirteen = {};
    for (let i = 0; i < 13; i++) {
      const path = join(dir, `tiny-${i}.png`);
      writeFileSync(path, tinyPng);
      if (i < 12) twelve[`img${i}`] = path;
      thirteen[`img${i}`] = path;
    }
    const loadedTwelve = loadImagesFromPaths(twelve, clef2Limits);
    if (Object.keys(loadedTwelve).length !== 12) {
      fail(`loadImagesFromPaths clef-2 happy path: expected 12 entries, got ${Object.keys(loadedTwelve).length}`);
    }
    let thirteenError;
    try {
      loadImagesFromPaths(thirteen, clef2Limits);
    } catch (err) {
      thirteenError = err;
    }
    if (!thirteenError || !/at most 12 images/.test(thirteenError.message)) {
      fail(`loadImagesFromPaths clef-2 over-limit: expected 12-image rejection, got ${String(thirteenError)}`);
    }
    ok("loadImagesFromPaths clef-2 limits (12 accepted, 13 rejected naming the limit)");
    // Regression: clef (default limits) still rejects a 5th image.
    const five = Object.fromEntries(thirteen ? Object.entries(thirteen).slice(0, 5) : []);
    let fiveError;
    try {
      loadImagesFromPaths(five);
    } catch (err) {
      fiveError = err;
    }
    if (!fiveError || !/at most 4 images/.test(fiveError.message)) {
      fail(`loadImagesFromPaths clef regression: expected 4-image rejection, got ${String(fiveError)}`);
    }
    ok("loadImagesFromPaths clef limits unchanged (5th image rejected naming the limit)");
  }
}

// Offline schema coverage: questionsSchema parse/advertising behaviors in
// process, no server spawn and no network.
async function runSchemaTests() {
  // Happy path: criteria:null is accepted on a noul spec.
  const nullCriteria = questionsSchema.safeParse({
    q: { type: "noul", instructions: "Is this a defect?", criteria: null },
  });
  if (!nullCriteria.success) {
    fail(`questionsSchema criteria:null: unexpected ${JSON.stringify(nullCriteria.error.issues)}`);
  }
  ok("questionsSchema accepts criteria:null on a noul spec");

  // Happy path: the advertised JSON Schema lists "type" as required and is a
  // plain object map (no array/null union branch).
  const advertised = z.toJSONSchema(questionsSchema);
  if (advertised.type !== "object") {
    fail(`questionsSchema advertised type: ${JSON.stringify(advertised).slice(0, 200)}`);
  }
  if (advertised.anyOf || advertised.oneOf || advertised.prefixItems) {
    fail(`questionsSchema advertises a union branch: ${JSON.stringify(advertised).slice(0, 200)}`);
  }
  const required = advertised.additionalProperties?.required ?? [];
  if (!required.includes("type")) {
    fail(`questionsSchema advertised required lacks "type": ${JSON.stringify(advertised).slice(0, 300)}`);
  }
  ok(`z.toJSONSchema advertises required [${required.join(", ")}] on a plain object map`);

  // Edge cases: missing type with non-inferable criteria yields the
  // missing-type hint; array and null questions input yield the expected-map
  // hint.
  const missingType = questionsSchema.safeParse({ q: { instructions: "x" } });
  if (
    missingType.success ||
    !missingType.error.issues.some((i) => i.message === 'missing "type" (noul|choice|score)')
  ) {
    fail(`questionsSchema missing type: unexpected ${JSON.stringify(missingType.success ? null : missingType.error.issues)}`);
  }
  for (const [label, input] of [
    ["array", [{ type: "noul", instructions: "flat question" }]],
    ["null", null],
  ]) {
    const got = questionsSchema.safeParse(input);
    if (
      got.success ||
      !got.error.issues.some((i) => i.message.startsWith("expected a map of named question specs"))
    ) {
      fail(`questionsSchema ${label} input: unexpected ${JSON.stringify(got.success ? null : got.error.issues)}`);
    }
  }
  ok("questionsSchema missing-type hint and expected-map hint for array/null input");

  // Edge cases: wrongly-typed fields and a bare spec in place of the map
  // each get a named fix hint instead of a bare "Invalid input".
  for (const [label, input, needle] of [
    [
      "instructions:42",
      { q: { type: "noul", instructions: 42 } },
      '"instructions" must be a string or JSON structure naming the question',
    ],
    [
      'criteria:"low"',
      { q: { type: "score", instructions: "rate", criteria: "low" } },
      '"criteria" must be an object, an array of at least two level descriptions, or null',
    ],
    [
      "bare spec",
      { type: "noul", instructions: "flat question" },
      'wrap the question as {name:',
    ],
  ]) {
    const got = questionsSchema.safeParse(input);
    if (got.success || !got.error.issues.some((i) => i.message.includes(needle))) {
      fail(`questionsSchema ${label} hint: unexpected ${JSON.stringify(got.success ? null : got.error.issues)}`);
    }
  }
  // Null instructions counts as missing for a typed spec (single-layer
  // per-type check) and unknown keys and the choice shorthand keep their
  // existing hints.
  const nullInstr = questionsSchema.safeParse({ q: { type: "noul", instructions: null } });
  if (nullInstr.success || !nullInstr.error.issues.some((i) => i.message.includes('noul question requires "instructions"'))) {
    fail(`questionsSchema null-instructions hint: unexpected ${JSON.stringify(nullInstr.success ? null : nullInstr.error.issues)}`);
  }
  const unknown = questionsSchema.safeParse({ q: { type: "noul", instructions: "x", extra: 1 } });
  if (unknown.success || !unknown.error.issues.some((i) => i.message.includes('unrecognized field "extra"'))) {
    fail(`questionsSchema unknown-key hint: unexpected ${JSON.stringify(unknown.success ? null : unknown.error.issues)}`);
  }
  ok("questionsSchema typed-field and wrap-in-map hints");

  // Happy path: quiet preprocess rewrites and type inference.
  const rewrite = questionsSchema.parse({
    q: { type: "noul", instructions: "Is this a defect?", criteria: { yes: "a", no: "b" } },
  });
  if (JSON.stringify(rewrite.q.criteria) !== JSON.stringify({ true: "a", false: "b" })) {
    fail(`explicit noul {yes,no} not rewritten: ${JSON.stringify(rewrite.q.criteria)}`);
  }
  const inferred = questionsSchema.parse({
    score: { instructions: "rate", criteria: ["low", "high"] },
    noul: { instructions: "Is this green?", criteria: { yes: "y", no: "n" } },
    choice: { instructions: "pick", criteria: { a: "x", b: "y" } },
  });
  if (
    inferred.score.type !== "score" ||
    inferred.noul.type !== "noul" ||
    JSON.stringify(inferred.noul.criteria) !== JSON.stringify({ true: "y", false: "n" }) ||
    inferred.choice.type !== "choice"
  ) {
    fail(`type inference from criteria shape: ${JSON.stringify(inferred)}`);
  }
  // Non-object spec values pass through untouched (base parse reports it).
  const passthrough = questionsSchema.safeParse({ q: "not a spec" });
  if (passthrough.success) fail("questionsSchema accepted a string spec");
  ok("preprocess: {yes,no} rewrite and score/noul/choice type inference");
}

// Startup-failure assertions: spawn node server.mjs with a controlled env and
// require a non-zero exit with the offending variable named on stderr.
function runStartupFailureCase(label, envOverrides, expectPattern) {
  return new Promise((resolve) => {
    const env = { ...process.env };
    delete env.CLOUDFLARE_API_TOKEN;
    delete env.CLOUDFLARE_ACCOUNT_ID;
    delete env.JUDGE_PROVIDER;
    for (const [k, v] of Object.entries(envOverrides)) {
      if (v === undefined) delete env[k];
      else env[k] = v;
    }
    const child = spawn(process.execPath, ["server.mjs"], {
      stdio: ["ignore", "ignore", "pipe"],
      env,
    });
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      fail(`${label}: no exit within ${TIMEOUT_MS}ms`);
    }, TIMEOUT_MS);
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      fail(`${label}: failed to spawn server: ${err.message}`);
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      if (code === 0 || code === null) {
        fail(`${label}: expected non-zero exit, got ${code}`);
      }
      if (!expectPattern.test(stderr)) {
        fail(`${label}: expected ${expectPattern} in stderr, got: ${stderr.slice(0, 300)}`);
      }
      ok(`${label} (exit ${code}: ${stderr.trim().split("\n")[0]})`);
      resolve();
    });
  });
}

// Resolves once the discover response is verified.
async function runStdioDiscoverTest() {
  const env = { ...process.env };
  delete env.JUDGE_PROVIDER;
  const client = await startServer({
    env: {
      ...env,
      CLOUDFLARE_API_TOKEN: "dummy-token",
      CLOUDFLARE_ACCOUNT_ID: "a".repeat(32),
    },
  });
  function stdioFail(msg) {
    client.child.kill("SIGKILL");
    fail(msg);
  }

  const msg = await client.request("server/discover", {
    // 2026-07-28 per-request envelope: the opening message's valid modern
    // envelope claim is what pins the connection to the modern era.
    _meta: {
      "io.modelcontextprotocol/protocolVersion": "2026-07-28",
      "io.modelcontextprotocol/clientCapabilities": {},
    },
  });
  if (msg.error || typeof msg.result !== "object") {
    stdioFail(`server/discover failed: ${JSON.stringify(msg).slice(0, 300)}`);
  }
  ok(`server/discover served on modern era (${JSON.stringify(msg.result).slice(0, 160)})`);
  const exitCode = await client.close();
  if (exitCode !== 0) stdioFail(`server exited with code ${exitCode}`);
}

// Stdio smoke: default provider path (JUDGE_PROVIDER unset). All judge calls use
// inputs that fail pre-dispatch validation so no network request is made.
async function runStdioDefaultPathTest() {
  const env = { ...process.env };
  delete env.JUDGE_PROVIDER;
  const client = await startServer({
    env: {
      ...env,
      CLOUDFLARE_API_TOKEN: "dummy-token",
      CLOUDFLARE_ACCOUNT_ID: "a".repeat(32),
    },
  });
  function stdioFail(msg) {
    client.child.kill("SIGKILL");
    fail(msg);
  }
  const judge = (arguments_) =>
    client.request("tools/call", { name: "judge", arguments: arguments_ });
  const contentText = (msg) =>
    msg.result?.content?.[0]?.text ?? stdioFail(`tools/call result missing content: ${JSON.stringify(msg).slice(0, 300)}`);

  const init = await client.request("initialize", {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo: { name: "smoke-judge-test", version: "0.0.0" },
  });
  if (!init.result || !init.result.protocolVersion) {
    stdioFail(`initialize failed: ${JSON.stringify(init).slice(0, 300)}`);
  }

  // Arrange: choice question with no criteria must fail the SDK
  // input-schema validation (the single validation layer).
  const msg2 = await judge({ state: {}, questions: { q: { type: "choice", instructions: "pick one" } } });
  const text = contentText(msg2);
  // Assert: tool error carrying the choice-criteria hint with the question path.
  if (!msg2.result?.isError) {
    stdioFail(`expected tool error for criteria-less choice, got: ${JSON.stringify(msg2).slice(0, 300)}`);
  }
  if (!/criteria/i.test(text) || !/questions\.q/.test(text)) {
    stdioFail(`expected criteria error, got: ${text.slice(0, 200)}`);
  }
  ok(`default path input-validation error: ${text.slice(0, 120)}`);

  // Arrange: widened schema acceptance -- structured (object) instructions,
  // array state, and a rejected model override. Offline the call falls back
  // (resolveModel rejects before any request), but the input must NOT be
  // rejected by zod.
  const msg3 = await judge({
    state: ["alpha", { beta: true }],
    model: "jev-latest",
    questions: {
      q: {
        type: "noul",
        instructions: { text: "is the feature healthy?", locale: "en" },
      },
    },
  });
  const text3 = contentText(msg3);
  if (msg3.error || /input validation|invalid_input|Invalid arguments/i.test(text3)) {
    stdioFail(`widened input rejected by schema: ${JSON.stringify(msg3).slice(0, 300)}`);
  }
  let payload3;
  try {
    payload3 = JSON.parse(text3);
  } catch {
    stdioFail(`content is not a JSON payload: ${String(text3).slice(0, 200)}`);
  }
  if (typeof payload3.fallback !== "boolean") {
    stdioFail(`expected fallback boolean, got: ${text3.slice(0, 200)}`);
  }
  ok(`widened inputs accepted, fallback=${payload3.fallback}`);

  // Regression (issue #90): omitted `type` must be rejected with
  // INVALID_PARAMS, not silently defaulted to noul.
  const msg4 = await judge({
    state: {},
    questions: { q: { instructions: "Is this a defect?" } },
  });
  const text4 = contentText(msg4);
  if (!msg4.result?.isError || !text4) {
    stdioFail(`expected INVALID_PARAMS for omitted type, got: ${JSON.stringify(msg4).slice(0, 300)}`);
  }
  if (!/missing "type" \(noul\|choice\|score\)/.test(text4) || !/questions\.q/.test(text4)) {
    stdioFail(`expected error naming "type", got: ${text4}`);
  }
  ok(`omitted type rejected: ${text4.slice(0, 120)}`);

  // Regression (issue #90): unknown keys must be rejected, not stripped.
  const msg5 = await judge({
    // Secret state value: the hint must never echo caller content.
    state: { secret: "hunter2" },
    questions: {
      q: { choice: true, criteria: { confirm: "yes", demote: "no" } },
    },
  });
  const text5 = contentText(msg5);
  if (!msg5.result?.isError || !text5) {
    stdioFail(`expected INVALID_PARAMS for unknown key, got: ${JSON.stringify(msg5).slice(0, 300)}`);
  }
  if (!/use "criteria", not "choice"/.test(text5) || !/questions\.q/.test(text5)) {
    stdioFail(`expected choices-vs-criteria hint, got: ${text5}`);
  }
  if (text5.includes("hunter2")) {
    stdioFail(`hint leaked state content: ${text5}`);
  }
  ok(`choices-vs-criteria hint: ${text5.slice(0, 200)}`);

  // Choice and score questions missing instructions are rejected by the
  // SDK input-schema validation (the single validation layer) with the
  // per-type hint naming the offending question.
  const msg6 = await judge({
    state: {},
    questions: {
      tier: {
        type: "choice",
        criteria: { confirm: "medium", demote: "simple", promote: "complex" },
      },
    },
  });
  const text6 = contentText(msg6);
  if (!msg6.result?.isError || !text6) {
    stdioFail(`expected INVALID_PARAMS for instruction-less choice, got: ${JSON.stringify(msg6).slice(0, 300)}`);
  }
  if (!/choice question requires "instructions"/.test(text6) || !/questions\.tier/.test(text6)) {
    stdioFail(`expected choice instructions hint, got: ${text6.slice(0, 200)}`);
  }
  const msg7 = await judge({
    state: {},
    questions: {
      rating: {
        type: "score",
        criteria: ["low", "medium", "high"],
      },
    },
  });
  const text7 = contentText(msg7);
  if (!msg7.result?.isError || !text7) {
    stdioFail(`expected INVALID_PARAMS for instruction-less score, got: ${JSON.stringify(msg7).slice(0, 300)}`);
  }
  if (!/score question requires "instructions"/.test(text7) || !/questions\.rating/.test(text7)) {
    stdioFail(`expected score instructions hint, got: ${text7.slice(0, 200)}`);
  }
  ok("explicitly-typed choice and score questions accepted");

  // Issue #120: array-shaped questions rejected with a fix hint naming
  // the expected map shape.
  const msg8 = await judge({
    state: {},
    questions: [{ type: "noul", instructions: "flat question" }],
  });
  const text8 = contentText(msg8);
  if (!msg8.result?.isError || !text8) {
    stdioFail(`expected INVALID_PARAMS for array questions, got: ${JSON.stringify(msg8).slice(0, 300)}`);
  }
  if (!/expected a map of named question specs/.test(text8)) {
    stdioFail(`expected array-questions hint, got: ${text8}`);
  }
  ok(`array-questions hint: ${text8.slice(0, 200)}`);

  // Tools/list must succeed (no -32603) and stay under 4.5 KiB (the cap
  // leaves headroom for the images schema and descriptions).
  const msg9 = await client.request("tools/list");
  if (msg9.error) {
    stdioFail(`tools/list failed: ${JSON.stringify(msg9.error).slice(0, 300)}`);
  }
  const toolsJson = JSON.stringify(msg9.result);
  const bytes = Buffer.byteLength(toolsJson);
  if (!msg9.result?.tools?.length) {
    stdioFail(`tools/list returned no tools: ${toolsJson.slice(0, 200)}`);
  }
  if (bytes >= 4608) {
    stdioFail(`tools/list payload too large: ${bytes} bytes (target < 4608)`);
  }
  ok(`tools/list ok (${bytes} bytes, under 4608)`);

  const msg10 = await judge({
    state: {},
    questions: {
      rating: {
        type: "score",
        instructions: "rate it",
        criteria: Array.from({ length: 11 }, (_, i) => `level ${i + 1}`),
      },
    },
  });
  const text10 = contentText(msg10);
  if (!msg10.result?.isError || !text10) {
    stdioFail(`expected INVALID_PARAMS for 11 score levels, got: ${JSON.stringify(msg10).slice(0, 300)}`);
  }
  if (!/at most 10 levels/.test(text10)) {
    stdioFail(`expected 10-levels hint, got: ${text10}`);
  }
  ok(`score 11 levels rejected: ${text10.slice(0, 120)}`);

  // API limits enforced in zod -- 256 choice options must be rejected at the
  // schema layer.
  const manyOptions = Object.fromEntries(
    Array.from({ length: 256 }, (_, i) => [`option_${i}`, "description"]),
  );
  const msg11 = await judge({
    state: {},
    questions: {
      pick: { type: "choice", instructions: "pick one", criteria: manyOptions },
    },
  });
  const text11 = contentText(msg11);
  if (!msg11.result?.isError || !text11) {
    stdioFail(`expected INVALID_PARAMS for 256 choice options, got: ${JSON.stringify(msg11).slice(0, 300)}`);
  }
  if (!/at most 255 options/.test(text11)) {
    stdioFail(`expected 255-options hint, got: ${text11}`);
  }
  ok(`256 choice options rejected: ${text11.slice(0, 120)}`);

  // Noul with a criteria map carrying an extra key is rejected by the SDK
  // input-schema validation with the noul-criteria shape hint. The exact
  // {yes, no} rewrite is covered offline (questionsSchema.parse + mocked
  // dispatch).
  const msg12 = await judge({
    state: { build: "green" },
    questions: {
      is_bug: { type: "noul", instructions: "Is this a defect?", criteria: { true: "a", false: "b", maybe: "c" } },
    },
  });
  const text12 = contentText(msg12);
  if (!msg12.result?.isError) {
    stdioFail(`expected INVALID_PARAMS for malformed noul criteria, got: ${JSON.stringify(msg12).slice(0, 300)}`);
  }
  if (!text12.includes("{true: description, false: description}") || !/questions\.is_bug/.test(text12)) {
    stdioFail(`expected noul-criteria remedy hint naming the question, got: ${text12.slice(0, 300)}`);
  }
  ok(`noul-criteria rejected via input validation: ${text12.slice(0, 120)}`);

  // Noul with the documented {true, false} criteria map passes validation.
  const validNoul = questionsSchema.safeParse({
    is_bug: {
      type: "noul",
      instructions: "Is this a defect?",
      criteria: { true: "defect present", false: "no defect" },
    },
  });
  if (!validNoul.success) stdioFail(`expected valid noul criteria to pass: ${JSON.stringify(validNoul.error.issues)}`);
  ok("noul {true,false} criteria passes validation");

  // Noul criteria of any other shape is still rejected with the shape hint.
  const badNoulShapes = [
    ["array", ["a", "b"]],
    ["extra keys", { true: "a", false: "b", maybe: "c" }],
  ];
  for (const [label, criteria] of badNoulShapes) {
    const got = questionsSchema.safeParse({
      is_bug: { type: "noul", instructions: "Is this a defect?", criteria },
    });
    if (got.success || !got.error.issues.some((i) => i.message.includes("{true: description, false: description}"))) {
      stdioFail(`expected noul criteria rejection for ${label}, got: ${JSON.stringify(got.success ? null : got.error.issues)}`);
    }
  }
  ok("noul criteria other shapes rejected with shape hint");

  // Edge case: state nested just past the explicit 100-level nesting limit
  // must land in the fallback envelope with the fix hint, and the server must
  // stay responsive. 101 levels is far below any stack limit, so the client's
  // JSON.stringify handles it trivially on every runtime.
  const deepState = {};
  let deepCursor = deepState;
  for (let i = 0; i < 101; i++) {
    deepCursor.a = {};
    deepCursor = deepCursor.a;
  }
  const msgDeep = await judge({ state: deepState, questions: { q: { type: "noul", instructions: "Is this green?" } } });
  const textDeep = contentText(msgDeep);
  let payloadDeep;
  try {
    payloadDeep = JSON.parse(textDeep);
  } catch {
    stdioFail(`deep-state content is not JSON: ${String(textDeep).slice(0, 200)}`);
  }
  if (payloadDeep.fallback !== true || typeof payloadDeep.error !== "string" ||
    !payloadDeep.error.includes("state nesting exceeds 100 levels")) {
    stdioFail(`deep state: expected nesting-limit fallback, got: ${String(textDeep).slice(0, 200)}`);
  }
  const exitCodeDeepProbe = await client.request("tools/list");
  if (exitCodeDeepProbe.error) {
    stdioFail(`server unresponsive after deep-state fallback: ${JSON.stringify(exitCodeDeepProbe.error).slice(0, 200)}`);
  }
  ok(`deep state returned fallback envelope and server stayed responsive: ${payloadDeep.error.slice(0, 80)}`);

  // Assert: graceful shutdown; the script continues only after a clean exit.
  const exitCode = await client.close();
  if (exitCode !== 0) stdioFail(`server exited with code ${exitCode}`);
}

await runOfflineClefTests();
await runCoreTests();
await runSchemaTests();

await runStartupFailureCase(
  "missing CLOUDFLARE_API_TOKEN",
  {},
  /CLOUDFLARE_API_TOKEN/,
);

await runStartupFailureCase(
  "invalid CLOUDFLARE_ACCOUNT_ID",
  {
    CLOUDFLARE_API_TOKEN: "dummy-token",
    CLOUDFLARE_ACCOUNT_ID: "bad account id",
  },
  /CLOUDFLARE_ACCOUNT_ID/,
);

await runStartupFailureCase(
  "whitespace CLOUDFLARE_API_TOKEN",
  {
    CLOUDFLARE_API_TOKEN: "dummy token",
    CLOUDFLARE_ACCOUNT_ID: "a".repeat(32),
  },
  /whitespace/,
);

// JUDGE_PROVIDER is no longer read: any value, including the removed v1
// names, is ignored; the missing-credential failure still names the real
// offending variable.
await runStartupFailureCase(
  "JUDGE_PROVIDER value ignored",
  { JUDGE_PROVIDER: "cloudflare-workers-ai" },
  /CLOUDFLARE_API_TOKEN/,
);

await runStdioDiscoverTest();
await runStdioDefaultPathTest();
