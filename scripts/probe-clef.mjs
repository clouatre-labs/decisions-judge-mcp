// Manual live probe of Clef behaviour: node scripts/probe-clef.mjs [model]
// Calls the Workers AI REST API directly, bypassing the provider, so the
// results describe the model and not this server. Not part of npm test.
// Needs Node >= 22.2 (zlib.crc32).
// See docs/audit/2026-12-29-clef-docs-alignment.md.

import zlib from "node:zlib";

const token = process.env.CLOUDFLARE_API_TOKEN?.trim();
const accountId = process.env.CLOUDFLARE_ACCOUNT_ID?.trim();
const model = process.argv[2] ?? "clef-2";

const redact = (text) =>
  [token, accountId].reduce((out, s) => (s ? out.replaceAll(s, "[redacted]") : out), String(text));

// Returns {status, answers}; statuses listed in `allow` are returned, any other failure throws.
async function judge(body, allow = []) {
  const url = `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/@cf/cloudflare/${model}`;
  const res = await fetch(url, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ model, ...body }),
    signal: AbortSignal.timeout(60_000),
  });
  const parsed = await res.json().catch(() => null);
  if (res.ok && parsed?.result?.answers) return { status: res.status, answers: parsed.result.answers };
  if (allow.includes(res.status)) return { status: res.status };
  const detail = parsed?.errors?.map((e) => e.message).join("; ") ?? "unexpected response";
  throw new Error(`HTTP ${res.status}: ${redact(detail).slice(0, 300)}`);
}

// Solid RGB PNG data URL; pixel(x, y) returns [r, g, b].
function png(size, pixel) {
  const chunk = (type, data) => {
    const out = Buffer.alloc(data.length + 12);
    out.writeUInt32BE(data.length, 0);
    out.write(type, 4);
    data.copy(out, 8);
    out.writeUInt32BE(zlib.crc32(out.subarray(4, data.length + 8)), data.length + 8);
    return out;
  };
  const stride = size * 3 + 1;
  const raw = Buffer.alloc(stride * size);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) raw.set(pixel(x, y), y * stride + 1 + x * 3);
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header.set([8, 2], 8);
  const file = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", header),
    chunk("IDAT", zlib.deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
  return `data:image/png;base64,${file.toString("base64")}`;
}

// Seeded shuffle (mulberry32) so every run sends the same requests.
function rng(seed) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function shuffle(list, random) {
  const out = [...list];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

const COLORS = {
  red: [220, 20, 20], green: [20, 160, 40], blue: [20, 40, 220], yellow: [250, 220, 0],
  black: [0, 0, 0], white: [255, 255, 255], orange: [255, 140, 0], purple: [130, 0, 160],
  pink: [255, 150, 190], brown: [120, 70, 20], gray: [128, 128, 128], cyan: [0, 220, 220],
};
const NAMES = ["alpha", "bravo", "charlie", "delta", "echo", "foxtrot", "golf", "hotel", "india", "juliet", "kilo", "lima"];

// 20 requests of four images, one color question per image, questions shuffled.
async function binding(label, reference) {
  const criteria = Object.fromEntries(Object.keys(COLORS).map((c) => [c, `the image is ${c}`]));
  let correct = 0;
  for (let trial = 0; trial < 20; trial++) {
    const random = rng(1000 + trial);
    const names = shuffle(NAMES, random).slice(0, 4);
    const colors = shuffle(Object.keys(COLORS), random).slice(0, 4);
    const images = colors.map((c) => png(128, () => COLORS[c]));
    const order = shuffle([0, 1, 2, 3], random);
    const questions = Object.fromEntries(
      order.map((i) => [
        `q${i}`,
        { type: "choice", instructions: `What is the color of ${reference(names[i], i + 1)}?`, criteria },
      ]),
    );
    const { answers } = await judge({ state: { task: "identify colors" }, questions, images });
    correct += order.filter((i) => answers[`q${i}`].choice === colors[i]).length;
  }
  console.log(`${model} image binding ${label}: ${correct}/80 correct`);
}

// Ten images filled 0 to 100% black, scored on five levels.
async function scoreImages() {
  const criteria = ["empty, no black", "about a quarter black", "about half black", "about three quarters black", "fully black"];
  let error = 0;
  for (let i = 0; i < 10; i++) {
    const level = i % 5;
    const images = [png(256, (x, y) => ((i < 5 ? y : x) < level * 64 ? [0, 0, 0] : [255, 255, 255]))];
    const questions = { f: { type: "score", instructions: "How much of image 1 is filled with black?", criteria } };
    const { answers } = await judge({ state: "fill", questions, images });
    error += Math.abs(answers.f.score - level);
  }
  console.log(`${model} score over images: mean absolute error ${(error / 10).toFixed(2)} levels`);
}

// About 80K tokens of digits, over every Clef context window, marker at the end.
async function oversized() {
  const state = `${"7319".repeat(20_000)} The secret color is purple.`;
  const criteria = { purple: null, green: null, "not stated": null };
  const questions = { c: { type: "choice", instructions: "What is the secret color stated in the state?", criteria } };
  const { status, answers } = await judge({ state, questions }, [413, 422]);
  const outcome = answers ? `accepted, answered "${answers.c.choice}"` : "rejected";
  console.log(`${model} oversized state: HTTP ${status}, ${outcome}`);
}

try {
  if (!token || !accountId) throw new Error("set CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID");
  if (!/^clef[a-z0-9-]*$/.test(model)) throw new Error(`not a Clef model name: ${model}`);
  await binding("by <name>", (name) => `<${name}>`);
  await binding("by <name> (image N)", (name, n) => `<${name}> (image ${n})`);
  await scoreImages();
  await oversized();
} catch (err) {
  console.error(redact(err.message));
  process.exitCode = 1;
}
