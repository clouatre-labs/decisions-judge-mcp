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
  // Schema-optional so a missing type reaches the refinement-stage fix hint
  // (a base-parse failure would collapse the union's error into a bare
  // wrapper message); the custom field error keeps the caller-visible fix
  // hint for non-string values instead of a bare zod "invalid_type" error.
  type: z
    .enum(["noul", "choice", "score"], {
      error: (iss) =>
        iss.input === undefined ? 'missing "type" (noul|choice|score)' : undefined,
    })
    .optional()
    .describe(
      "noul = yes/no probability; choice = pick an option; score = ordered rating.",
    ),
  // Required for choice and score; for noul, criteria may stand in.
  instructions: entryType
    .nullable()
    .optional()
    .describe(
      "Narrow, self-contained, predicate-positive question text; one trait per question. Required for choice, score, and noul.",
    ),
  // noul: {true, false} descriptions (optional). choice: {option: description|null}.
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
    ])
    .optional()
    .describe(
      "choice: {option: description|null}; score: ordered level descriptions (2-10); omit for noul.",
    ),
};

const specError = {
  // Unknown keys (e.g. a "choice": true shorthand) must reject, not be
  // stripped -- with a caller-visible fix hint naming the offending field.
  error: (iss) => {
    const key = iss.keys?.[0] ?? iss.path?.at(-1);
    if (key === "choice" || key === "choices") {
      return `use "criteria", not "${key}"`;
    }
    return `unrecognized field "${key}"; use "type", "instructions", "criteria"`;
  },
};

const specRefinements = (spec, ctx) => {
  // Missing type surfaces as the named fix hint (see specFields.type).
  if (spec.type === undefined) {
    ctx.addIssue({
      code: "custom",
      path: ["type"],
      message: 'missing "type" (noul|choice|score)',
    });
  }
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
      message:
        "choice criteria supports at most 255 options; reduce options or split into multiple choice questions",
    });
  }
  // API limit: score questions accept at most 10 levels (kept out of the
  // zod .max() so the union still parses and this hint names the limit).
  if (Array.isArray(spec.criteria) && spec.criteria.length > 10) {
    ctx.addIssue({
      code: "custom",
      path: ["criteria"],
      message:
        "score criteria supports at most 10 levels; reduce levels or split into multiple score questions",
    });
  }
};

// Advertised spec: "type" is required in the JSON Schema served by tools/list.
// The same spec carries the refinement-stage fix hints (API limits): the
// caller-visible messages live here only, one shape for both advertising and
// hints.
export const questionSpec = z
  .strictObject(
    {
      type: specFields.type,
      instructions: specFields.instructions,
      criteria: specFields.criteria,
    },
    specError,
  )
  .superRefine(specRefinements);

// Questions map with pre-parse fix hints: an array (or null) reaches the
// caller as a named hint rather than a bare zod "expected object" error.
// Spec-level hints (missing type, unknown keys, API limits) come from
// questionSpec itself; no parallel hints variant is needed.
export const questionsSchema = z
  .union([
    z.record(z.string().min(1), questionSpec),
    z.array(z.unknown()),
    z.null(),
  ])
  .superRefine((qs, ctx) => {
    if (Array.isArray(qs)) {
      ctx.addIssue({
        code: "custom",
        message: 'expected a map of named question specs, got an array; use {name: {type: "noul", instructions: "..."}}',
      });
      return;
    }
    if (qs === null || qs === undefined) {
      ctx.addIssue({
        code: "custom",
        message: 'expected a map of named question specs; use {name: {type: "noul", instructions: "..."}}',
      });
    }
  });
