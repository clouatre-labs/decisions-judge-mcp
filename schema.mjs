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
  // Base-required, so the advertised schema carries required: ["type"]; the
  // custom field error keeps the caller-visible fix hint instead of a bare
  // zod "required" error.
  type: z
    .enum(["noul", "choice", "score"], {
      error: (iss) =>
        iss.input === undefined ? 'missing "type" (noul|choice|score)' : undefined,
    })
    .describe(
      "noul = yes/no probability; choice = pick an option; score = ordered rating.",
    ),
  // Required for choice and score; for noul, criteria may stand in.
  instructions: entryType
    .nullable()
    .optional()
    .describe(
      "Narrow, self-contained, predicate-positive question text; one trait per question. Required for choice and score; a noul question may carry criteria instead.",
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

// Hint spec: same shape and unknown-key rejection, but without descriptions
// (the strict variant carries those into the advertised schema) and with
// "type" schema-optional so a missing type surfaces as the refinement-stage
// fix hint; the strict variant's base-parse failure would otherwise collapse
// the union's error into a bare wrapper message.
const questionSpecHints = z
  .strictObject(
    {
      // Deliberately shapeless except for "type": this branch exists for the
      // parse-time fix hints, not for advertising (the strict variant carries
      // the full field shapes); field-shape mismatches surface as the named
      // validateQuestions hints or the fallback envelope instead.
      type: z
        .enum(["noul", "choice", "score"], {
          error: (iss) =>
            iss.input === undefined ? 'missing "type" (noul|choice|score)' : undefined,
        })
        .optional(),
      instructions: z.unknown().optional(),
      criteria: z.unknown().optional(),
    },
    specError,
  )
  .superRefine((spec, ctx) => {
    if (spec.type === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["type"],
        message: 'missing "type" (noul|choice|score)',
      });
    }
  });

// Questions map with pre-parse fix hints: an array (or other non-map) reaches
// the caller as a named hint rather than a bare zod "expected object" error.
export const questionsSchema = z
  .union([
    z.record(z.string().min(1), questionSpec),
    z.record(z.string().min(1), questionSpecHints),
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
      return;
    }
    // API limits checked here (not only inside the spec refinements) so a
    // spec that fails a limit while passing the hint variant's parse still
    // reaches the caller as a named hint instead of a union wrapper error.
    for (const [name, spec] of Object.entries(qs)) {
      // API limit: choice questions accept at most 255 options.
      if (
        spec.type === "choice" &&
        spec.criteria &&
        !Array.isArray(spec.criteria) &&
        Object.keys(spec.criteria).length > 255
      ) {
        ctx.addIssue({
          code: "custom",
          path: [name, "criteria"],
          message:
            "choice criteria supports at most 255 options; reduce options or split into multiple choice questions",
        });
      }
      // API limit: score questions accept at most 10 levels (kept out of the
      // zod .max() so the union still parses and this hint names the limit).
      if (Array.isArray(spec.criteria) && spec.criteria.length > 10) {
        ctx.addIssue({
          code: "custom",
          path: [name, "criteria"],
          message:
            "score criteria supports at most 10 levels; reduce levels or split into multiple score questions",
        });
      }
    }
  });
