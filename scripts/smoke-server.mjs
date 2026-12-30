// Smoke test for the MCP stdio server (no network): starts server.mjs with
// dummy credentials, calls the judge tool with a malformed question expecting
// an SDK input-validation tool error, calls it with an unreferenced image
// expecting a fallback envelope, and calls it with invalid input expecting a
// tool error. Exits 0 on success, non-zero on any failure or timeout.
import { startServer } from "./lib/stdio-client.mjs";

const CLEF_ENV = {
  CLOUDFLARE_API_TOKEN: "smoke-test-token",
  CLOUDFLARE_ACCOUNT_ID: "0".repeat(32),
};

let server;
function fail(msg) {
  console.error(`smoke-server: FAIL: ${msg}`);
  server?.child.kill("SIGKILL");
  process.exit(1);
}

try {
  server = await startServer({
    env: { ...process.env, ...CLEF_ENV },
    captureStderr: true,
    collectNotifications: true,
  });

  // Arrange: initialize handshake.
  const init = await server.request("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "smoke-server", version: "0.0.0" },
  });
  if (!init.result?.serverInfo?.name) fail("initialize handshake failed");
  server.notify("notifications/initialized");

  // Act: list tools; the judge tool must be advertised.
  const tools = await server.request("tools/list", {});
  const judge = tools.result?.tools?.find((t) => t.name === "judge");
  if (!judge) fail("judge tool not advertised");

  // Assert: the description stays short (MCP guidance: 1-2 sentences) and the
  // model contract and state shape live in the field descriptions.
  const desc = typeof judge.description === "string" ? judge.description : "";
  if (desc.length > 400) fail(`description is ${desc.length} chars; expected <= 400`);
  if (/jev/i.test(desc)) fail("description still names a typesafe model");
  const props = judge.inputSchema?.properties ?? {};
  const modelDesc = String(props.model?.description ?? "");
  if (!modelDesc.includes("clef-2") || !modelDesc.includes("JUDGE_MODEL")) {
    fail("model field description does not state the clef model contract");
  }
  if (!String(props.state?.description ?? "").includes("JSON object, array, or JSON string")) {
    fail("state field description does not advise object, array, or JSON string state");
  }
  // Issue #193: descriptions must preempt recurring caller mistakes.
  const qDesc = String(props.questions?.description ?? "");
  if (!qDesc.includes('"noul"') || !qDesc.includes("instructions") || !qDesc.includes("JSON string")) {
    fail("questions field description lacks the question spec shape example");
  }
  const imgDesc = String(props.images?.description ?? "");
  if (!imgDesc.includes("one image per request") || !imgDesc.includes("<name>")) {
    fail("images field description lacks the reference rule or the one-image advice");
  }
  if ((qDesc + imgDesc).includes("cannot reference images")) {
    fail("field descriptions still exclude score questions from images");
  }

  // Act: a noul question whose criteria carries an extra key is rejected by
  // the SDK input-schema validation (the single validation layer) as a tool
  // error before the handler runs -- no network call happens (dummy
  // credentials). The hint names the question and the remedy, never the
  // criteria values.
  const malformed = await server.request("tools/call", {
    name: "judge",
    arguments: {
      state: { build: "green" },
      questions: {
        is_bug: { type: "noul", instructions: "Is this a defect?", criteria: { true: "a", false: "b", maybe: "c" } },
        clean: { type: "noul", instructions: "Is this green?" },
      },
    },
  });
  const malformedText = malformed.result?.content?.[0]?.text;
  if (!malformed.result?.isError || typeof malformedText !== "string") {
    fail(`expected tool error for malformed question, got: ${JSON.stringify(malformed.result).slice(0, 200)}`);
  }
  if (!malformedText.includes('{true: description, false: description}') || !/questions\.is_bug/.test(malformedText)) {
    fail(`input-validation error does not name the question and remedy: ${malformedText.slice(0, 200)}`);
  }

  // Act: an unreferenced image entry is rejected inside the handler with a
  // fallback envelope (this exercises the handler's own fallback path that
  // the input-validation rejection above skips).
  const ok = await server.request("tools/call", {
    name: "judge",
    arguments: {
      state: { build: "green" },
      questions: {
        clean: { type: "noul", instructions: "Is this green?" },
      },
      images: { shot: "definitely-missing.png" },
    },
  });
  const text = ok.result?.content?.[0]?.text;
  if (typeof text !== "string") fail("judge call returned no text content");
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    fail(`judge output is not JSON: ${text.slice(0, 120)}`);
  }
  if (parsed.fallback !== true || typeof parsed.error !== "string") {
    fail(`expected fallback envelope, got: ${text.slice(0, 120)}`);
  }
  if (!parsed.error.startsWith('images map entry "shot"')) {
    fail(`fallback hint does not name the offending image: ${parsed.error.slice(0, 160)}`);
  }
  if (!parsed.error.includes("not referenced by any question")) {
    fail(`fallback hint does not state the remedy: ${parsed.error.slice(0, 160)}`);
  }

  // Act: give the server a tick to flush the stderr diagnostic line and the
  // loggingMessage notification for the fallback judge call above.
  await new Promise((resolve) => setTimeout(resolve, 100));
  // Assert: exactly one stderr diagnostic line with model, latency_ms, fallback.
  const diagLines = server.stderrLines.filter((l) => {
    try {
      const d = JSON.parse(l);
      return d.latency_ms !== undefined && d.fallback !== undefined;
    } catch {
      return false;
    }
  });
  if (diagLines.length !== 1) {
    fail(`expected 1 stderr diagnostic line, got ${diagLines.length}: ${server.stderrLines.join(" | ").slice(0, 300)}`);
  }
  let diag;
  try {
    diag = JSON.parse(diagLines[0]);
  } catch {
    fail(`diagnostic line is not JSON: ${diagLines[0].slice(0, 120)}`);
  }
  // Fallback envelopes carry no model key; when present it must be a string.
  // latency_ms and fallback:true are always emitted.
  if (diag.model !== undefined && typeof diag.model !== "string") {
    fail("diagnostic line model is not a string");
  }
  if (!(typeof diag.latency_ms === "number" && diag.latency_ms >= 0)) {
    fail("diagnostic line missing numeric latency_ms");
  }
  if (diag.fallback !== true) fail("diagnostic line missing fallback:true");
  // Assert: a loggingMessage notification arrived for the judge call.
  const logNotifs = server.notifications.filter((n) => n.method === "notifications/message");
  if (logNotifs.length < 1) fail("no loggingMessage notification received");

  // Act: invalid input (questions as array) must return a tool error, not crash.
  const bad = await server.request("tools/call", {
    name: "judge",
    arguments: { state: {}, questions: ["not-a-map"] },
  });
  if (!bad.result?.isError) fail("invalid input did not produce a tool error");

  // Edge case: with model omitted, the image count limit follows JUDGE_MODEL
  // and is checked before any file is read (the paths do not exist).
  const flashServer = await startServer({
    env: { ...process.env, ...CLEF_ENV, JUDGE_MODEL: "clef-flash" },
    captureStderr: true,
  });
  await flashServer.request("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "smoke-server", version: "0.0.0" },
  });
  flashServer.notify("notifications/initialized");
  const five = ["a", "b", "c", "d", "e"];
  const overCount = await flashServer.request("tools/call", {
    name: "judge",
    arguments: {
      state: {},
      questions: { q: { type: "noul", instructions: five.map((n) => `<${n}>`).join(" ") } },
      images: Object.fromEntries(five.map((n) => [n, `/none/${n}`])),
    },
  });
  await flashServer.close();
  const overCountText = String(overCount.result?.content?.[0]?.text);
  if (!overCountText.includes("at most 4 images")) {
    fail(`JUDGE_MODEL count limit: expected 4-image rejection, got ${overCountText.slice(0, 200)}`);
  }

  // Assert: the "decisions-judge-mcp/schema" subpath exports the shared
  // question specs and keeps their caller-visible fix hints.
  const schema = await import("../schema.mjs");
  for (const name of ["entryType", "questionSpec", "questionsSchema"]) {
    if (!schema[name]) fail(`schema subpath does not export ${name}`);
  }
  const missingType = schema.questionsSchema.safeParse({ a: { instructions: "x" } });
  if (missingType.success || !missingType.error.issues[0].message.includes('missing "type"')) {
    fail("schema subpath lost the missing-type fix hint");
  }

  // Assert: graceful shutdown. close() ends stdin (serveStdio exits when stdin
  // ends); wait for the child so it flushes V8 coverage before we do.
  const exitCode = await server.close();
  if (exitCode !== 0) fail(`server exited with code ${exitCode}`);

  console.log("smoke-server: PASS");
  process.exit(0);
} catch (err) {
  fail(err.message);
}
