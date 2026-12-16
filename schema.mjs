// Judge question schema, shared with aptu.dev (/v1/judge and /mcp)
// through the "decisions-judge-mcp/schema" subpath. server.mjs imports it;
// the zod specs and their caller-visible fix hints live here only.

import { z } from "zod";

// EntryType: SDK accepts a string or arbitrary JSON structure.
export const entryType = z.union([
  z.string().min(1),
  z.record(z.string(), z.unknown()),
  z.array(z.unknown()),
]);

// Shared spec internals: the strict variant advertises "type" as required in
// the JSON Schema served by tools/list; the loose variant keeps the
// refinement-stage fix hints working (a base-parse failure inside the union
// would collapse every hint into a bare "Invalid input" wrapper).
const specFields = {
  type: z
    .enum(["noul", "choice", "score"], {
      error: (iss) =>
        iss.input === undefined ? 'missing "type" (noul|choice|score)' : undefined,
    })
    .describe(
      "noul = yes/no probability; choice = pick an option; score = ordered rating.",
    ),
  instructions: z
    .union([entryType, z.null()], {
      error: () => '"instructions" must be a string or JSON structure naming the question',
    })
    .optional()
    .describe(
      "Narrow, self-contained, predicate-positive question text; one trait per question. Required for choice, score, and noul.",
    ),
  // noul: null or {true, false} descriptions. choice: {option: description|null}.
  // score: [level descriptions] (>= 2). The array has no .min() here: a
  // too-short array must reach superRefine so the hint names the score
  // criteria rule instead of a bare union failure.
  criteria: z
    .union([
      z.record(
        z.string(),
        z.union([
          z.string().min(1),
          z.record(z.string(), z.unknown()),
          z.array(z.unknown()),
          z.null(),
        ]),
      ),
      z.array(z.unknown()),
      z.null(),
    ], {
      error: () =>
        '"criteria" must be an object, an array of at least two level descriptions, or null',
    })
    .optional()
    .describe(
      "choice: {option: description|null}; score: ordered level descriptions (2-10); noul accepts null or optional {true: description, false: description}.",
    ),
};

const specError = {
  // Unknown keys must reject, not be stripped -- with a fix hint naming the
  // offending field. A root-level invalid type (the spec itself is not an
  // object) falls back to the questions-map hint. A bare question sent in
  // place of the map (record keys are the spec's own field names) points at
  // the {name: {...}} shape instead of "unrecognized field".
  error: (iss) => {
    const key = iss.keys?.[0] ?? iss.path?.at(-1);
    if (key === undefined) {
      return 'expected a map of named question specs; use {name: {type: "noul", instructions: "..."}}';
    }
    if (key === "choice" || key === "choices") {
      return `use "criteria", not "${key}"`;
    }
    if (key === "type" || key === "instructions" || key === "criteria") {
      return 'expected a map of named question specs; wrap the question as {name: {type: "noul", instructions: "..."}}';
    }
    return `unrecognized field "${key}"; use "type", "instructions", "criteria"`;
  },
};

// Quiet spec normalization, applied before validation: (a) explicit noul
// {yes, no} string criteria is rewritten to {true, false}; (b) a missing type
// is inferred from the criteria shape (array of >= 2 -> score, {true, false}
// or {yes, no} string map -> noul, any other plain object -> choice). Never
// runs when the caller already named a type. Non-object spec values pass
// through untouched so the base parse reports the failure.
const normalizeSpec = (spec) => {
  if (!spec || typeof spec !== "object" || Array.isArray(spec)) return spec;
  // Clef rejects a null criteria outright (HTTP 422); null is schema-accepted
  // only as "no criteria", so the key is dropped before any dispatch.
  if (spec.criteria === null) {
    const { criteria: _dropped, ...rest } = spec;
    spec = rest;
  }
  const { type, criteria } = spec;
  const isStringMap = (value) =>
    !!value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.values(value).every((v) => typeof v === "string");
  const keysOf = (value) => Object.keys(value).sort().join(",");
  const noulRewrite = (yes, no) => ({ true: yes, false: no });
  if (type === "noul" && isStringMap(criteria) && keysOf(criteria) === "no,yes") {
    return { ...spec, criteria: noulRewrite(criteria.yes, criteria.no) };
  }
  if (type !== undefined) return spec;
  if (Array.isArray(criteria)) {
    return criteria.length >= 2 ? { ...spec, type: "score" } : spec;
  }
  if (isStringMap(criteria)) {
    const keys = keysOf(criteria);
    if (keys === "false,true") return { ...spec, type: "noul" };
    if (keys === "no,yes") {
      return { ...spec, type: "noul", criteria: noulRewrite(criteria.yes, criteria.no) };
    }
    return { ...spec, type: "choice" };
  }
  if (criteria && typeof criteria === "object") return { ...spec, type: "choice" };
  return spec;
};

const hasInstructions = (spec) =>
  spec.instructions !== undefined &&
  spec.instructions !== null &&
  (typeof spec.instructions === "string"
    ? spec.instructions.length > 0
    : typeof spec.instructions === "object");

// Per-type checks: the single validation layer for question specs. These run
// in superRefine (never union base-parse, which would collapse the hints to
// bare "Invalid input") and carry the exact caller-visible hint texts.
const specRefinements = (spec, ctx) => {
  const addIssue = (path, message) =>
    ctx.addIssue({ code: "custom", path: [path], message });
  // API limit: choice questions accept at most 255 options.
  if (
    spec.type === "choice" &&
    spec.criteria &&
    !Array.isArray(spec.criteria) &&
    Object.keys(spec.criteria).length > 255
  ) {
    addIssue(
      "criteria",
      "choice criteria supports at most 255 options; reduce options or split into multiple choice questions",
    );
  }
  // API limit: score questions accept at most 10 levels.
  if (Array.isArray(spec.criteria) && spec.criteria.length > 10) {
    addIssue(
      "criteria",
      "score criteria supports at most 10 levels; reduce levels or split into multiple score questions",
    );
  }
  if (spec.type === undefined) {
    // A typeless spec with a too-short criteria array never infers a type;
    // reject it with the criteria-type hint.
    if (Array.isArray(spec.criteria) && spec.criteria.length < 2) {
      addIssue(
        "criteria",
        '"criteria" must be an object, an array of at least two level descriptions, or null',
      );
    }
    return;
  }
  if (!hasInstructions(spec)) {
    addIssue(
      "instructions",
      `${spec.type} question requires "instructions"; add instructions text naming the question`,
    );
  }
  if (spec.type === "choice") {
    if (!spec.criteria || Array.isArray(spec.criteria) || typeof spec.criteria !== "object") {
      addIssue(
        "criteria",
        'choice question requires "criteria" as an object of {option: description}; add criteria mapping each option name to a description',
      );
    } else if (Object.keys(spec.criteria).length < 2) {
      addIssue(
        "criteria",
        "choice criteria requires at least 2 options; add more options to the criteria map",
      );
    }
  } else if (spec.type === "score") {
    if (!Array.isArray(spec.criteria) || spec.criteria.length < 2) {
      addIssue(
        "criteria",
        'score question requires "criteria" as an ordered array of at least two level descriptions; add criteria like ["low", "high"]',
      );
    }
  } else if (spec.type === "noul") {
    // normalizeSpec already dropped null criteria; anything remaining must
    // be the exact {true, false} string map.
    const c = spec.criteria;
    if (c !== undefined) {
      const valid =
        c &&
        !Array.isArray(c) &&
        typeof c === "object" &&
        Object.keys(c).length === 2 &&
        typeof c.true === "string" &&
        typeof c.false === "string";
      if (!valid) {
        addIssue(
          "criteria",
          "noul criteria must be an object of {true: description, false: description} (what yes and no mean); other shapes get HTTP 422 from the clef provider",
        );
      }
    }
  }
};

// Advertised spec: "type" is required in the JSON Schema served by
// tools/list; the same spec carries the refinement-stage fix hints.
export const questionSpec = z.preprocess(
  normalizeSpec,
  z
    .strictObject(
      {
        type: specFields.type,
        instructions: specFields.instructions,
        criteria: specFields.criteria,
      },
      specError,
    )
    .superRefine(specRefinements),
);

// Questions map with a pre-parse fix hint: an array, null, or missing value
// reaches the caller as a named hint rather than a bare zod "expected
// object" error.
export const questionsSchema = z.record(z.string().min(1), questionSpec, {
  error: () => 'expected a map of named question specs; use {name: {type: "noul", instructions: "..."}}',
});
