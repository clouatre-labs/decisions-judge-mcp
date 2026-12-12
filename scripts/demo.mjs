// Demo transcript for docs/demo.tape (VHS). Spawns node server.mjs over
// newline-delimited JSON-RPC stdio and runs two judge scenes:
//   Scene 1: the README Example tools/call, pretty-printed result.
//   Scene 2: server spawned with dummy clef credentials, showing the
//            guaranteed {fallback: true, error} envelope for a question the
//            clef contract rejects before any request.
// Scene 1 always prints the checked-in README Example response fixture
// (deterministic, offline, no cost). A live API call runs only when both
// DEMO_LIVE=1 and CLOUDFLARE_API_TOKEN are set in the environment.
// Never echoes environment values. Node >= 22, no dependencies.
import { startServer } from "./lib/stdio-client.mjs";

const TIMEOUT_MS = 15_000;

// Small delay helper so the demo output is readable in the rendered GIF.
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ANSI SGR codes for JSON token classes (resolved by the terminal theme).
const C = { key: "\x1b[36m", string: "\x1b[32m", number: "\x1b[35m", bool: "\x1b[31m", reset: "\x1b[0m" };

// Pretty-print JSON with dependency-free syntax highlighting. Emits plain
// text when stdout is not a TTY (CI/smoke piping). Key coloring runs first
// (matching `"key":`) so string values are not clobbered.
function highlightJson(obj) {
  const json = JSON.stringify(obj, null, 2);
  if (!process.stdout.isTTY) return json;
  const r = C.reset;
  const keyed = json.replace(
    /"(\\.|[^"\\])*"(?=\s*:)/g,
    (m) => `${C.key}${m}${r}`,
  );
  return keyed
    .replace(/(?<!\\)"((\\.|[^"\\])*)"(?=(,|\s*[}\]]|$))/g, (m) => `${C.string}${m}${r}`)
    .replace(/: (-?\d+(?:\.\d+)?(?:e[+-]?\d+)?)/gi, (_, n) => `: ${C.number}${n}${r}`)
    .replace(/: (true|false|null)/g, (m) => `: ${C.bool}${m.slice(2)}${r}`);
}

// README Example input, verbatim.
const JUDGE_ARGS = {
  state: { tests: "passing", lint: "clean", filesChanged: 3 },
  questions: {
    ready_to_merge: {
      type: "noul",
      instructions: "Is this change safe to merge?",
    },
    next_step: {
      type: "choice",
      instructions: "What should the agent do next?",
      criteria: {
        merge: "create the merge commit",
        iterate: "keep refining the change",
        escalate: "hand back to the human",
      },
    },
  },
};

// README Example response, verbatim (offline fixture for Scene 1).
const README_EXAMPLE_RESPONSE = {
  answers: {
    ready_to_merge: { type: "noul", noul: 0.93 },
    next_step: {
      type: "choice",
      choice: "merge",
      confidence: 0.97,
      probabilities: { merge: 0.97, iterate: 0.02, escalate: 0.01 },
    },
  },
  model: "clef",
  usage: { input_tokens: 214, output_tokens: 18 },
  fallback: false,
};

// Environment variables unrelated to the clef provider. Scrubbed from the
// child env so the demo scenes are deterministic.
const PROVIDER_ENV_KEYS = [
  "CLOUDFLARE_API_TOKEN",
  "CLOUDFLARE_ACCOUNT_ID",
];

// Dummy clef credentials so the child server starts without real ones; the
// outage-scene judge call is rejected before any request, so they are never
// used on the network.
const DUMMY_CLEF_ENV = {
  CLOUDFLARE_API_TOKEN: "demo-dummy-token",
  CLOUDFLARE_ACCOUNT_ID: "0".repeat(32),
};

// Outage-scene input: a noul question carrying criteria is rejected by the
// clef pre-dispatch gate, guaranteeing an offline fallback envelope.
const OUTAGE_ARGS = {
  state: JUDGE_ARGS.state,
  questions: {
    ready_to_merge: {
      type: "noul",
      instructions: "Is this change safe to merge?",
      criteria: { yes: "safe", no: "unsafe" },
    },
  },
};

// Spawn server.mjs and run one judge tools/call over MCP stdio, returning the
// parsed JSON payload from the tool's text content. Uses the shared stdio
// test client (same helper as the smoke scripts) for spawn, framing, and
// request/response handling.
async function runJudge({ judgeArguments, childEnv }) {
  const env = { ...process.env };
  for (const key of PROVIDER_ENV_KEYS) delete env[key];
  Object.assign(env, childEnv);
  const server = await startServer({ env, timeoutMs: TIMEOUT_MS, captureStderr: true });
  try {
    // Arrange: initialize handshake.
    const init = await server.request("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "demo", version: "0.0.0" },
    });
    if (!init.result?.serverInfo?.name) {
      throw new Error("initialize handshake failed");
    }
    server.notify("notifications/initialized");
    // Act: one judge tools/call; the payload is the tool's text content.
    const res = await server.request("tools/call", {
      name: "judge",
      arguments: judgeArguments,
    });
    if (res.error !== undefined) {
      throw new Error(`tool call failed: ${JSON.stringify(res.error)}`);
    }
    const text = res.result?.content?.[0]?.text;
    if (typeof text !== "string") {
      throw new Error("malformed tool response: missing content text");
    }
    let payload;
    try {
      payload = JSON.parse(text);
    } catch {
      throw new Error("unexpected tool output");
    }
    if (typeof payload !== "object" || payload === null) {
      throw new Error("unexpected tool output: not an object");
    }
    return payload;
  } finally {
    // The demo kills the child so VHS scenes never wait on stdin close.
    server.child.kill("SIGKILL");
  }
}

// Scene 1: fixture-first. Live call only on explicit DEMO_LIVE=1 opt-in.
await sleep(400);
console.log("\n== judge: success ==");
await sleep(600);
if (process.env.DEMO_LIVE === "1" && process.env.CLOUDFLARE_API_TOKEN) {
  console.log(highlightJson(await runJudge({ judgeArguments: JUDGE_ARGS, childEnv: {} })));
} else {
  // Deterministic checked-in fixture: no cost, no network.
  console.log(highlightJson(README_EXAMPLE_RESPONSE));
}
await sleep(1500);

// Scene 2: guaranteed fallback envelope -- the question is rejected before
// any request, so no real credentials are needed.
const outage = await runJudge({ judgeArguments: OUTAGE_ARGS, childEnv: DUMMY_CLEF_ENV });
if (outage.fallback !== true) {
  console.error("outage scene failed: expected fallback envelope");
  process.exit(1);
}
if (typeof outage.error !== "string") {
  console.error(
    "outage scene failed: expected error field to be a string, got: " +
      JSON.stringify(outage.error),
  );
  process.exit(1);
}
console.log("\n== judge: fallback envelope (clef pre-dispatch rejection) ==");
await sleep(600);
console.log(highlightJson(outage));
await sleep(1500);
await sleep(1000);
console.log("\ndone.");
