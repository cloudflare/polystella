import { TRANSLATION_FAILURE_CODES, type TranslationOutcome } from "@cloudflare/polystella-core";
import * as z from "zod";
import { type ProviderCall, usageSchema } from "./calls.js";
import type { ReadContent } from "./content.js";

/** Why a text or a locale has an error or a warning. */
export const PROBLEM_CODES = [...TRANSLATION_FAILURE_CODES, "STRUCTURE_CHANGED", "CAPACITY_UNAVAILABLE", "NO_GLOSSARY"] as const;
export type TranslationProblemCode = (typeof PROBLEM_CODES)[number];

/** What a call that got no slot has as its provider error's code. No provider was asked. */
export const NO_SLOT = "constellation:no-slot";
export const TOO_LARGE_FOR_A_MINUTE = "constellation:too-large";
const NO_SLOT_PROBLEMS = new Map<string | undefined, TranslationProblemCode>([
  [NO_SLOT, "CAPACITY_UNAVAILABLE"],
  [TOO_LARGE_FOR_A_MINUTE, "SEGMENT_TOO_LARGE"],
]);

/** Why a request failed although it ran. */
export const RESULT_CODES = [
  "TRANSLATION_FAILED",
  "DEADLINE_EXCEEDED",
  "CAPACITY_UNAVAILABLE",
  "OUTPUT_TOO_LONG",
  "INVALID_CONTENT",
] as const;
export type TranslationResultCode = (typeof RESULT_CODES)[number];

// These schemas describe the answers in the API's OpenAPI document and give them their types. Nothing is parsed with them.
export const problemSchema = z
  .object({
    code: z.enum(PROBLEM_CODES),
    message: z.string().describe("What went wrong, in words. The wording can change."),
    segment: z
      .string()
      .optional()
      .describe(
        "The text it is about: a paragraph counted from 1, a catalog key, a path such as products[0].name, or body:3 for the " +
          "fourth text of a Markdown document. Absent when it is about the whole locale.",
      ),
    details: z
      .array(z.string())
      .optional()
      .describe("The glossary entries that were missed. Only for accounts that also have glossary:read on the content source."),
  })
  .describe("A problem with one locale's translation.");

export type TranslationProblem = z.infer<typeof problemSchema>;

const statusSchema = z
  .enum(["success", "partial", "failed"])
  .describe("partial: some texts couldn't be translated. failed: none could, or the content can't be used.");

export type TranslationStatus = z.infer<typeof statusSchema>;

export const localeSchema = z
  .object({
    status: statusSchema,
    content: z
      .unknown()
      .optional()
      .describe(
        "In the form the request had. Texts that failed are in their original words, or left out of a catalog. Absent when the locale failed.",
      )
      .meta({ type: ["string", "object", "array"] }),
    modelsUsed: z.array(z.string()).describe("The models whose text is in content."),
    warnings: z.array(problemSchema),
    errors: z.array(problemSchema),
    usage: usageSchema,
    cache: z
      .object({ hits: z.number(), misses: z.number(), bypassed: z.number() })
      .describe("Texts by where they came from. Nothing is cached yet, so hits is always 0."),
  })
  .describe("The translation into one locale.");

export type LocaleTranslation = z.infer<typeof localeSchema>;

const resultSchema = z.object({
  error: z.string().optional().describe("Why the request failed, in words. Set only when no locale has a usable translation."),
  code: z.enum(RESULT_CODES).optional(),
  status: statusSchema,
  results: z.record(z.string(), localeSchema).describe("By target locale."),
  usage: usageSchema,
  retryAfterSeconds: z
    .number()
    .optional()
    .describe(
      "Seconds to wait before sending the texts with CAPACITY_UNAVAILABLE again. Set whenever there is one, whatever the status. Repeat " +
        "a 503 or 500 with the same Idempotency-Key. After a 200, whose answer is kept, send what is missing with a new one.",
    )
    .meta({ type: "integer" }),
});

export type TranslationResult = z.infer<typeof resultSchema>;

export const answerSchema = z
  .object({
    requestId: z.string().describe("The same as the X-Request-Id header."),
    replayOf: z
      .string()
      .optional()
      .describe(
        "The requestId of the first request with this Idempotency-Key, when this answer is its answer again. usage is what it cost.",
      ),
    ...resultSchema.shape,
  })
  .describe("The answer of a translation that ran.");

/** `replayOf` is the id of the request that made the result, when that was an earlier one with the same `Idempotency-Key`. */
export type TranslationAnswer = Omit<z.infer<typeof answerSchema>, "requestId">;

const PROBLEMS: Partial<Record<TranslationProblemCode, string>> = {
  PLACEHOLDER_MISMATCH: "The translation lost, added or changed a placeholder",
  MARKUP_MISMATCH: "The translation changed a link, code, a component or another part that isn't wording",
  INVALID_MESSAGE: "The translation isn't a valid message, or its plural forms are wrong for the locale",
  INVALID_SOURCE_MESSAGE: "The message isn't valid ICU, so it wasn't sent. Correct it",
  GLOSSARY_MISMATCH: "The translation doesn't follow the glossary",
  UNTRANSLATED: "The translation is still the original text. If it should stay the same, add its words to Do not translate",
  INCOMPLETE_REPLY: "The model's reply was incomplete or malformed",
  OUTPUT_TOO_LONG: "The translation is longer than the model may write in one reply",
  SEGMENT_TOO_LARGE: "The text and what is sent beside it are too long for one model call",
  DEADLINE_EXCEEDED: "Time ran out before this text was translated",
  CAPACITY_UNAVAILABLE: "No call to a model could start in time for this text. Send it again later",
};

const problem = (code: TranslationProblemCode, segment: string, details: string[] | undefined): TranslationProblem => ({
  code,
  message: PROBLEMS[code] ?? "The model provider couldn't answer",
  segment,
  ...(details === undefined ? {} : { details }),
});

/** Why a text failed. A finding of our own check, the only validator, carries its code as `rule`. */
const codesOf = (outcome: Extract<TranslationOutcome, { status: "failed" }>): TranslationProblemCode[] => [
  ...new Set(
    outcome.codes.flatMap((code): TranslationProblemCode[] =>
      code === "BLOCKED_BY_VALIDATOR" && outcome.findings?.length
        ? outcome.findings.map(({ rule }) => (rule as TranslationProblemCode | undefined) ?? code)
        : [(code === "PROVIDER_ERROR" && NO_SLOT_PROBLEMS.get(outcome.providerError?.code)) || code],
    ),
  ),
];

export function localeResult(
  { format, texts, write }: ReadContent,
  outcomes: ReadonlyMap<string, TranslationOutcome>,
  localeWarnings: TranslationProblem[],
): Omit<LocaleTranslation, "usage" | "cache"> {
  const errors: TranslationProblem[] = [];
  const warnings = [...localeWarnings];
  const modelsUsed = new Set<string>();
  const translations = new Map<string, string>();
  for (const { id, name } of texts) {
    const outcome = outcomes.get(id);
    if (outcome?.status === "translated") {
      modelsUsed.add(outcome.modelId);
      translations.set(id, outcome.translation);
      if (outcome.warnings) warnings.push(problem("GLOSSARY_MISMATCH", name, outcome.warnings));
      continue;
    }
    const codes: TranslationProblemCode[] = outcome === undefined ? ["PROVIDER_ERROR"] : codesOf(outcome);
    // Core's reasons for several codes come in one list, where a provider's words can stand beside the glossary's.
    const onlyCoreWords = codes.every((code) => code === "GLOSSARY_MISMATCH" || code === "UNTRANSLATED");
    // Core gives reasons in the order of its codes, and one for UNTRANSLATED, which names no glossary entry.
    const missed = codes.includes("UNTRANSLATED") ? outcome?.reasons.slice(0, -1) : outcome?.reasons;
    const details = onlyCoreWords ? missed : undefined;
    errors.push(...codes.map((code) => problem(code, name, code === "GLOSSARY_MISMATCH" ? details : undefined)));
  }
  const content = translations.size === 0 ? undefined : written(write, translations);
  if (content !== undefined)
    return { status: translations.size === texts.length ? "success" : "partial", content, modelsUsed: [...modelsUsed], warnings, errors };
  if (translations.size > 0)
    errors.push({ code: "STRUCTURE_CHANGED", message: `The translated ${format} content no longer has the structure it was sent with` });
  return { status: "failed", modelsUsed: [], warnings: localeWarnings, errors };
}

/** Undefined when a translation broke the content, which can also make it impossible to read. */
function written(write: ReadContent["write"], translations: ReadonlyMap<string, string>): unknown {
  try {
    return write(translations);
  } catch {
    return undefined;
  }
}

/**
 * `result` for an account that may not read the glossary. It names what goes in, never what stays out, so a field added
 * later is hidden from that account until it is listed here.
 */
export function withoutGlossary({ error, code, status, results, usage, retryAfterSeconds }: TranslationResult): TranslationResult {
  const known = (problems: TranslationProblem[]): TranslationProblem[] =>
    problems.map((p) => ({ code: p.code, message: p.message, segment: p.segment }));
  const locales = Object.entries(results).map(([locale, r]): [string, LocaleTranslation] => [
    locale,
    {
      status: r.status,
      content: r.content,
      modelsUsed: r.modelsUsed,
      warnings: known(r.warnings),
      errors: known(r.errors),
      usage: r.usage,
      cache: r.cache,
    },
  ]);
  return { error, code, status, results: Object.fromEntries(locales), usage, retryAfterSeconds };
}

export function overallStatus(locales: LocaleTranslation[]): TranslationStatus {
  const [first] = locales;
  return first && locales.every(({ status }) => status === first.status) ? first.status : "partial";
}

export const NO_CALL_COULD_START = "No call to a model could start in time, so nothing was sent and nothing was paid. Try again later";

/** Only when one thing is all that went wrong, and it is in what the caller sent, can the caller fix it. Time can be one of several. */
export function failure(locales: LocaleTranslation[], calls: readonly ProviderCall[]): Pick<TranslationResult, "error" | "code"> {
  const only = (code: string): boolean => locales.every(({ errors }) => errors.every((e) => e.code === code));
  if (only("OUTPUT_TOO_LONG"))
    return { error: "Every translation is longer than the model may write in one reply. Send shorter texts", code: "OUTPUT_TOO_LONG" };
  if (only("INVALID_SOURCE_MESSAGE")) return { error: "No message is valid ICU. Each locale's errors name them", code: "INVALID_CONTENT" };
  const some = (code: string): boolean => locales.some(({ errors }) => errors.some((e) => e.code === code));
  // A call that was sent can have been paid, however it ended, so only without one is it safe to send the same again.
  if (some("CAPACITY_UNAVAILABLE"))
    return only("CAPACITY_UNAVAILABLE") && calls.length === 0
      ? { error: NO_CALL_COULD_START, code: "CAPACITY_UNAVAILABLE" }
      : {
          error: "Nothing was translated. Some of the texts got no turn, but that isn't all that went wrong. Each locale's errors say why",
          code: "TRANSLATION_FAILED",
        };
  if (some("DEADLINE_EXCEEDED")) {
    const isLimited = calls.length > 0 && calls.every(({ error }) => error === "http_429");
    const advice = isLimited
      ? "The model provider limits how much may be sent to it. Try again later"
      : calls.length === 0
        ? "Nothing was sent to a model. Try again later, or send fewer texts if it keeps happening"
        : "Send fewer texts or locales at a time";
    return { error: `Time ran out before anything was translated. ${advice}`, code: "DEADLINE_EXCEEDED" };
  }
  return { error: "Nothing could be translated. Each locale's errors say why", code: "TRANSLATION_FAILED" };
}
