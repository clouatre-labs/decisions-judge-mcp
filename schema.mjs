// Judge question schema, shared with aptu.dev (/v1/judge and /mcp)
// through the "decisions-judge-mcp/schema" subpath. server.mjs imports it;
// the zod specs and their caller-visible fix hints live here only.

import { z } from "zod";

import { SCHEMA_HINTS } from "./hints.mjs";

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
  // Required. The custom field error keeps the caller-visible fix hint when
  // the key is missing (iss.input === undefined) or not one of the three
  // known types, instead of a bare zod "invalid_type" error.
  type: z
    .enum(["noul", "choice", "score"], {
      error: (iss) =>
        iss.input === undefined ? SCHEMA_HINTS.missingType : undefined,
    })
    .describe(
      "noul = yes/no probability; choice = pick an option; score = ordered rating.",
    ),
  // Required for choice and score; for noul, criteria may stand in. The
  // union-level error keeps wrongly-typed values (e.g. instructions: 42) on
  // a named fix hint instead of a bare "Invalid input".
  instructions: z
    .union([entryType, z.null()], { error: () => SCHEMA_HINTS.instructionsType })
    .optional()
    .describe(
      "Narrow, self-contained, predicate-positive question text; one trait per question. Required for choice, score, and noul.",
    ),
  // noul: null or {true, false} descriptions. choice: {option: description|null}.
  // score: [level descriptions] (>= 2).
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
      z
        .array(z.unknown())
        .min(2),
      z.null(),
    ], { error: () => SCHEMA_HINTS.criteriaType })
    .optional()
    .describe(
      "choice: {option: description|null}; score: ordered level descriptions (2-10); noul accepts null or optional {true: description, false: description}.",
    ),
};

const specError = {
  // Unknown keys (e.g. a "choice": true shorthand) must reject, not be
  // stripped -- with a caller-visible fix hint naming the offending field.
  // A root-level invalid type (the spec itself is not an object) falls back
  // to the questions-map hint.
  error: (iss) => {
    const key = iss.keys?.[0] ?? iss.path?.at(-1);
    if (key === undefined) return SCHEMA_HINTS.expectedMap;
    if (key === "choice" || key === "choices") {
      return SCHEMA_HINTS.useCriteriaNot(key);
    }
    // A bare question sent in place of the map: the record keys are the
    // spec's own field names. Point at the {name: {...}} shape instead of
    // "unrecognized field".
    if (key === "type" || key === "instructions" || key === "criteria") {
      return SCHEMA_HINTS.wrapInMap;
    }
    return SCHEMA_HINTS.unrecognizedField(key);
  },
};

// Quiet spec normalization, applied before validation: (a) an explicit noul
// type with {yes, no} string criteria is rewritten to {true, false}; (b) a
// missing type is inferred from the criteria shape (array of >= 2 -> score,
// {true, false} or {yes, no} string map -> noul, any other plain object ->
// choice). Never runs when the caller already named a type. Non-object spec
// values pass through untouched so the base parse reports the failure.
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
  // (a) explicit noul type: only the exact {yes, no} string map is rewritten.
  if (type === "noul" && isStringMap(criteria) && keysOf(criteria) === "no,yes") {
    return { ...spec, criteria: noulRewrite(criteria.yes, criteria.no) };
  }
  // No inference when the caller named a type.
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

const specRefinements = (spec, ctx) => {
  // API limit: choice questions accept at most 255 options.
  if (
    spec.type === "choice" &&
    spec.criteria &&
    !Array.isArray(spec.criteria) &&
    Object.keys(spec.criteria).length > 255
  ) {
    ctx.addIssue({
      code: "custom",
      path: ["criteria"],
      message: SCHEMA_HINTS.choiceMaxOptions,
    });
  }
  // API limit: score questions accept at most 10 levels (kept out of the
  // zod .max() so the union still parses and this hint names the limit).
  if (Array.isArray(spec.criteria) && spec.criteria.length > 10) {
    ctx.addIssue({
      code: "custom",
      path: ["criteria"],
      message: SCHEMA_HINTS.scoreMaxLevels,
    });
  }
};

// Advertised spec: "type" is required in the JSON Schema served by tools/list.
// The same spec carries the refinement-stage fix hints (API limits): the
// caller-visible messages live here only, one shape for both advertising and
// hints.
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
// reaches the caller as a named hint rather than a bare zod "expected object"
// error. Spec-level hints (missing type, unknown keys, API limits) come from
// questionSpec itself; no parallel hints variant is needed.
export const questionsSchema = z.record(z.string().min(1), questionSpec, {
  error: () => SCHEMA_HINTS.expectedMap,
});
