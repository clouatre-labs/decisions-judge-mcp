# Audit: Alignment with the Cloudflare Clef Documentation -- December 2026

Date: 2026-12-29  
Commit: 26828f5 (main)  
Version: v3.0.0  
Toolchain: Node v26.15.1 / @modelcontextprotocol/server 2.6.0 / zod 4.6.7 / models clef, clef-2, clef-flash

## See Also

- [2026-11-24-image-rubric-rerun.md](2026-11-24-image-rubric-rerun.md) -- image accuracy measured on jev-1.14.0
- [2026-11-25-judge-integration-clef-transport.md](2026-11-25-judge-integration-clef-transport.md) -- the move to Clef
- Issues #310 (image binding), #311 (score over images), #312 (default model, truncation guidance), #313 (this record)

## Purpose

Compare v3.0.0 with Cloudflare's current Clef documentation and with live behaviour, record which differences are acted on and why the others are not, and keep the probes so that the next model release can be checked the same way.

## Methodology

1. **Vendor docs fetched 2026-12-29**: the decision-models concept page, the model pages and input and output schemas, limits, errors, pricing and changelog under `developers.cloudflare.com/workers-ai`.
2. **Live tree**: `server.mjs`, `core.mjs`, `providers/clef.mjs` and `README.md` at the commit above.
3. **2026-12-29 review runs**: the live figures recorded in #310, #311 and #312, plus the first accuracy run and the criteria comparison below.
4. **Probe output**: `node scripts/probe-clef.mjs <model>`, run the same day on clef, clef-2 and clef-flash. It calls the REST API directly, so later provider fixes leave its results unchanged.

Verdicts apply to the claim in each finding's title: **CONFIRMED** (live result or tree), **PARTIAL** (holds in part or impact unmeasured), **REFUTED** (does not hold). Live results vary slightly between runs.

## Probe Output

| Probe | clef | clef-2 | clef-flash |
| --- | --- | --- | --- |
| Image binding by `<name>` | 23/80 | 23/80 | 14/80 |
| Image binding by `<name> (image N)` | 80/80 | 80/80 | 78/80 |
| Score over images, mean absolute error in levels | 0.13 | 0.02 | 0.13 |
| State of about 80K tokens | HTTP 422 | HTTP 422 | HTTP 422 |

## Findings: Acted On

### 1. Multi-image questions are answered about the wrong image (CONFIRMED, high)

v3.0.0 sends `images` as an unnamed array, so Clef cannot tell which image `<name>` means; the [input schema](https://developers.cloudflare.com/workers-ai/models/clef-2/schema-input.json) has no image name field. The call succeeds with a confident-looking answer. In the review runs, four images per request scored 23/80 (clef), 21/80 (clef-2) and 13/80 (clef-flash) by `<name>`, against 80/80, 80/80 and 79/80 by `<name> (image N)`; with 12 images on clef-2 the figures were 8/96 and 184/192. Single-image calls are unaffected. **Action**: tracked in #310.

Reproduce: the two binding lines of `node scripts/probe-clef.mjs clef-2`, and `git show 26828f5:providers/clef.mjs | grep -A3 'function buildClefImages'`.

### 2. Rejecting score questions over images has no basis in Clef (CONFIRMED, medium)

`validateImages` in v3.0.0 refuses the combination. The [input schema](https://developers.cloudflare.com/workers-ai/models/clef-2/schema-input.json) states no such restriction and the live API answers these requests: ten images filled 0 to 100% black, scored on five levels, gave a mean absolute error of 0.02 levels on clef-2 and 0.12 on clef and clef-flash in the review runs. **Action**: tracked in #311.

Reproduce: the score line of `node scripts/probe-clef.mjs clef-2`, and `git show 26828f5:core.mjs | grep 'not supported with images'`.

### 3. clef-2 should replace clef as the default (CONFIRMED, medium)

Cloudflare calls clef-2 its [most accurate decision model yet](https://developers.cloudflare.com/changelog/post/2026-12-11-clef-2-workers-ai/), with the same API, [price](https://developers.cloudflare.com/workers-ai/platform/pricing/) and context window as clef. The first run of 300 rows per dataset was judged insufficient to decide:

| Dataset | clef | clef-2 | Exact McNemar p |
| --- | --- | --- | --- |
| BoolQ | 93.7% | 93.7% | tied |
| ARC-Challenge | 98.0% | 99.7% | 0.063 |
| MNLI | 84.0% | 90.0% | 0.0096 |

A held-out rule was then fixed before running 700 fresh rows per dataset: pooled exact McNemar p < 0.01, no dataset significantly worse, and p95 latency within 1.5x.

| Dataset | clef | clef-2 | Exact McNemar p |
| --- | --- | --- | --- |
| BoolQ | 90.1% | 90.4% | 0.89 |
| ARC-Challenge | 97.6% | 99.6% | 0.00012 |
| MNLI | 82.9% | 87.1% | 0.0032 |
| Pooled (discordant 60/106) | | | 0.00044 |

clef-2 passed. p95 passed narrowly: latency p50/p95 was 176/395 ms on clef and 190/578 ms on clef-2, 1.46x at p95 against the limit of 1.5x. All figures in this finding come from the review runs. **Action**: tracked in #312.

Reproduce: the [accuracy script](#accuracy-findings-3-and-8); the probe does not measure accuracy.

### 4. Oversized state is silently truncated (REFUTED, medium)

The [model pages](https://developers.cloudflare.com/workers-ai/models/clef-2/) say text state is truncated to fit, and the v3.0.0 README says clef-flash does so silently. Every oversized request tried was rejected instead. In the review runs, clef-flash returned HTTP 413 at about 40K tokens, clef and clef-2 returned HTTP 422 at about 80K, and a 65,141-token state that succeeded alone returned HTTP 422 once an image was added.

The [limits script](#limits-findings-4-and-7) adds, the same day: all three models accepted 60,142 and 65,482 input tokens and returned HTTP 422 for 80K digits and for 65,340 digits plus a small image. A 250 KB prose state (39,959 tokens on clef) succeeded on clef and clef-2 and returned HTTP 413 on clef-flash, naming an *estimated* 64,016 tokens against 24,576. A length sweep on clef-flash accepted 194,563 characters of prose and refused 215,038, although the first already exceeds the [documented 24,576-token window](https://developers.cloudflare.com/workers-ai/models/clef-flash/) at 30,402 real tokens. The refusal therefore depends on neither the documented window nor the real token count, and its exact rule is unknown. clef-flash also answered correctly about a sentence placed after 60,000 digits, so the end of that state was read. **Action**: the README wording is tracked in #312.

Reproduce: the limits script, or the oversized line of `node scripts/probe-clef.mjs clef-flash`.

### 5. The README's image accuracy evidence was measured on another model (CONFIRMED, medium)

The v3.0.0 README cites the 2026-11-24 rubric rerun, which measured jev-1.14.0; this server now calls only Clef. **Action**: #310 points the image paragraph at this audit.

Reproduce: `grep -n 'jev-1.14.0' docs/audit/2026-11-24-image-rubric-rerun.md` and `git show 26828f5:README.md | grep 'image-rubric-rerun'`.

## Findings: Not Acted On

### 6. Support clef-omni: skip (CONFIRMED gap, low)

[clef-omni](https://developers.cloudflare.com/workers-ai/models/clef-omni/schema-input.json) is hosted and `resolveModel` rejects it. What it adds is audio and video input, and the `judge` tool has no input for either. **Action**: none; revisit with a caller that has audio or video.

Reproduce: `curl -s https://developers.cloudflare.com/workers-ai/models/clef-omni/schema-input.json | grep -oE '"(audio|videos)": *\{'`.

### 7. Check the 64-question limit locally: skip (REFUTED as a gap)

The [schema](https://developers.cloudflare.com/workers-ai/models/clef-2/schema-input.json) allows 1 to 64 questions. 64 succeed, and 65 return HTTP 422 naming the limit on clef and clef-2 (review runs) and on clef-flash (limits script). That message reaches the caller in the fallback envelope, so a local copy of the limit would add only drift risk. **Action**: the README states the limit.

Reproduce: the [limits script](#limits-findings-4-and-7).

### 8. Criteria descriptions raise accuracy: no guidance change (REFUTED on these datasets)

The [concept page](https://developers.cloudflare.com/workers-ai/concepts/decision-models/) advises describing what each option means. On 300 rows, descriptions against none showed no significant difference for any model (review runs, exact McNemar):

| Dataset | Model | None | Described | p |
| --- | --- | --- | --- | --- |
| BoolQ | clef | 93.7% | 92.3% | 0.13 |
| BoolQ | clef-2 | 93.7% | 91.7% | 0.11 |
| BoolQ | clef-flash | 92.7% | 90.7% | 0.070 |
| MNLI | clef | 84.0% | 83.7% | 1.0 |
| MNLI | clef-2 | 90.0% | 88.0% | 0.15 |
| MNLI | clef-flash | 81.7% | 84.0% | 0.19 |

These datasets have self-explanatory labels, so the result does not cover options whose names are ambiguous. **Action**: none.

Reproduce: the [accuracy script](#accuracy-findings-3-and-8) with a `+desc` arm.

### 9. Send rejectIfBusy: skip (CONFIRMED available, low)

[`options.rejectIfBusy`](https://developers.cloudflare.com/workers-ai/features/reject-if-busy/) returns HTTP 429 instead of queueing. It helps a caller with another route to try; this server has one backend, and `timeout_ms` already bounds the wait. **Action**: none.

Reproduce: `curl -s https://developers.cloudflare.com/workers-ai/features/reject-if-busy/index.md | grep rejectIfBusy`.

## Summary Table

| # | Claim | Verdict | Action |
| --- | --- | --- | --- |
| 1 | Multi-image questions hit the wrong image | CONFIRMED, high | #310 |
| 2 | Score over images is rejected without cause | CONFIRMED, medium | #311 |
| 3 | clef-2 should be the default | CONFIRMED, medium | #312 |
| 4 | Oversized state is silently truncated | REFUTED | #312 |
| 5 | Image evidence predates Clef | CONFIRMED, medium | #310 |
| 6 | clef-omni support | CONFIRMED gap, low | None |
| 7 | Local 64-question check | REFUTED | README line only |
| 8 | Criteria descriptions raise accuracy | REFUTED | None |
| 9 | rejectIfBusy | CONFIRMED, low | None |

## Reproduction

Set `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`, and run everything from the repository root. The probe needs Node >= 22.2.

```sh
for m in clef clef-2 clef-flash; do node scripts/probe-clef.mjs $m; done
```

### Limits (findings 4 and 7)

Save as `limits.mjs` and run `node limits.mjs`.

```js
import { clefJudge } from "./providers/clef.mjs";

const noul = { type: "noul", instructions: "Is the build green?" };
const ask = (n) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`q${i}`, noul]));
const digits = (n) => "7319".repeat(n / 4);
const image = { // 32x32 black PNG
  mime: "image/png",
  base64: "iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAAGUlEQVR4nO3BMQEAAADCoPVP7WENoAAAAG4MIAABt9NlCQAAAABJRU5ErkJggg==",
};
const marker = {
  type: "choice",
  instructions: "What is the secret color stated in the state?",
  criteria: { purple: null, green: null, "not stated": null },
};
const cases = [
  ["64 questions", "green", ask(64)],
  ["65 questions", "green", ask(65)],
  ["60K digits", digits(60_000), ask(1)],
  ["60K digits then a marker", `${digits(60_000)} The secret color is purple.`, { c: marker }],
  ["65K digits", digits(65_340), ask(1)],
  ["65K digits and an image", digits(65_340), ask(1), { a: image }],
  ["80K digits", digits(80_000), ask(1)],
  ["250 KB prose", "The deployment log records routine activity. ".repeat(5688), ask(1)],
];
for (const model of ["clef", "clef-2", "clef-flash"]) {
  for (const [label, state, questions, images] of cases) {
    try {
      const r = await clefJudge({ state, questions, images, model });
      console.log(model, label, 200, r.usage.input_tokens, r.answers.c?.choice ?? "");
    } catch (e) {
      console.log(model, label, e.status, e.message.slice(0, 160));
    }
  }
}
```

### Accuracy (findings 3 and 8)

| Dataset | Config | Split | Question type |
| --- | --- | --- | --- |
| `google/boolq` | `default` | `validation` | noul |
| `allenai/ai2_arc` | `ARC-Challenge` | `test` | choice |
| `nyu-mll/multi_nli` | `default` | `validation_matched` | choice |

Rows come in pages of 100. The first run used offsets 0 to 200 and the held-out run offsets 300 to 900. A noul answer is correct when `noul >= 0.5` matches the label. To inspect a page:

```sh
curl -s 'https://datasets-server.huggingface.co/rows?dataset=google/boolq&config=default&split=validation&offset=300&length=100'
```

Save the script, which holds the exact prompts, as `accuracy.mjs`. Its arguments are two arms (a model, or a model with `+desc`) and the first and last offsets:

```sh
node accuracy.mjs clef clef-2 0 200          # finding 3, first run
node accuracy.mjs clef clef-2 300 900        # finding 3, held-out run (4,200 requests)
node accuracy.mjs clef clef+desc 0 200       # finding 8; repeat for clef-2 and clef-flash
```

```js
import { clefJudge } from "./providers/clef.mjs";

const [a, b, from, to] = process.argv.slice(2);
const labels = ["entailment", "neutral", "contradiction"];
const yesNo = { true: "the passage supports answering yes", false: "the passage supports answering no, or does not support yes" };
const nli = {
  entailment: "the premise makes the hypothesis definitely true",
  neutral: "the hypothesis might be true or false given the premise",
  contradiction: "the premise makes the hypothesis definitely false",
};
// Each task returns [state, question, isCorrect].
const tasks = [
  ["google/boolq", "default", "validation", (r, desc) => [
    { passage: r.passage },
    { type: "noul", instructions: `According to the passage: ${r.question}?`, ...(desc && { criteria: yesNo }) },
    (x) => x.noul >= 0.5 === r.answer,
  ]],
  ["allenai/ai2_arc", "ARC-Challenge", "test", (r) => [
    { question: r.question },
    { type: "choice", instructions: "Which option correctly answers the question?", criteria: Object.fromEntries(r.choices.label.map((l, i) => [l, r.choices.text[i]])) },
    (x) => x.choice === r.answerKey,
  ]],
  ["nyu-mll/multi_nli", "default", "validation_matched", (r, desc) => [
    { premise: r.premise, hypothesis: r.hypothesis },
    { type: "choice", instructions: "What is the relation of the hypothesis to the premise?", criteria: desc ? nli : Object.fromEntries(labels.map((l) => [l, null])) },
    (x) => x.choice === labels[r.label],
  ]],
];
// Exact two-sided McNemar test on the discordant counts.
const mcnemar = (x, y) => {
  let sum = 0;
  for (let i = 0, lc = 0; i <= Math.min(x, y); lc += Math.log((x + y - i) / (i + 1)), i++) sum += Math.exp(lc - (x + y) * Math.LN2);
  return Math.min(1, 2 * sum).toPrecision(2);
};
const latency = { [a]: [], [b]: [] };
const pooled = [0, 0];
for (const [dataset, config, split, build] of tasks) {
  if (dataset === "allenai/ai2_arc" && `${a}${b}`.includes("+desc")) continue; // options are already text
  const correct = { [a]: 0, [b]: 0 };
  const only = [0, 0];
  let n = 0;
  for (let offset = Number(from); offset <= Number(to); offset += 100) {
    const res = await fetch(`https://datasets-server.huggingface.co/rows?dataset=${dataset}&config=${config}&split=${split}&offset=${offset}&length=100`);
    for (const { row } of (await res.json()).rows) {
      const ok = {};
      for (const arm of n % 2 ? [a, b] : [b, a]) {
        const [model, desc] = arm.split("+");
        const [state, question, check] = build(row, desc);
        const start = performance.now();
        const r = await clefJudge({ state, questions: { q: question }, model });
        latency[arm].push(performance.now() - start);
        ok[arm] = check(r.answers.q);
        correct[arm] += ok[arm];
      }
      n++;
      if (ok[a] !== ok[b]) only[ok[a] ? 0 : 1]++;
    }
  }
  pooled[0] += only[0];
  pooled[1] += only[1];
  console.log(dataset, `n=${n}`, a, correct[a], b, correct[b], `discordant ${only.join("/")} p=${mcnemar(...only)}`);
}
console.log(`pooled discordant ${pooled.join("/")} p=${mcnemar(...pooled)}`);
for (const arm of [a, b]) {
  const l = latency[arm].sort((x, y) => x - y);
  console.log(arm, "p50", l[l.length >> 1].toFixed(0), "p95", l[Math.floor(l.length * 0.95)].toFixed(0));
}
```
