// Caller-visible question-hint messages, single-sourced so each literal
// exists exactly once. Imported by core.mjs (pre-dispatch validation) and
// schema.mjs (zod fix hints). This module imports nothing from core or
// schema, so no circular imports are possible.

// Prefix naming the offending question so a multi-question request can be
// fixed in one round-trip. Aggregates only -- never echoes spec content
// (instructions/criteria values) back to the caller.
export const questionHintPrefix = (name) => `questions.${name}: `;

// Pre-dispatch validation hints (core.mjs validateQuestionSpec).
export const HINTS = {
  choiceRequiresInstructions:
    'choice question requires "instructions"; add instructions text naming the question',
  choiceRequiresCriteriaMap:
    'choice question requires "criteria" as an object of {option: description}; add criteria mapping each option name to a description',
  choiceCriteriaMinOptions:
    "choice criteria requires at least 2 options; add more options to the criteria map",
  scoreRequiresInstructions:
    'score question requires "instructions"; add instructions text naming the question',
  scoreRequiresCriteriaArray:
    'score question requires "criteria" as an ordered array of at least two level descriptions; add criteria like ["low", "high"]',
  noulRequiresInstructions:
    'noul question requires "instructions"; add instructions text naming the question',
  noulCriteriaShape:
    "noul criteria must be an object of {true: description, false: description} (what yes and no mean); other shapes get HTTP 422 from the clef provider",
};

// Schema fix hints (schema.mjs specFields, specError, specRefinements,
// questionsSchema superRefine).
export const SCHEMA_HINTS = {
  missingType: 'missing "type" (noul|choice|score)',
  useCriteriaNot: (key) => `use "criteria", not "${key}"`,
  unrecognizedField:
    (key) => `unrecognized field "${key}"; use "type", "instructions", "criteria"`,
  choiceMaxOptions:
    "choice criteria supports at most 255 options; reduce options or split into multiple choice questions",
  scoreMaxLevels:
    "score criteria supports at most 10 levels; reduce levels or split into multiple score questions",
  expectedMap:
    'expected a map of named question specs; use {name: {type: "noul", instructions: "..."}}',
  wrapInMap:
    'expected a map of named question specs; wrap the question as {name: {type: "noul", instructions: "..."}}',
  instructionsType:
    '"instructions" must be a string or JSON structure naming the question',
  criteriaType:
    '"criteria" must be an object, an array of at least two level descriptions, or null',
};
