import { TRANSLATION_FAILURE_CODES, type TranslationFailureCode, type TranslationOutcome } from "@cloudflare/polystella-core";
import * as z from "zod";
import { type ProviderCall, usageSchema } from "./calls.js";
import { openCodes } from "./codes.js";
import type { ReadContent } from "./content.js";

/** Why a text or a locale has an error or a warning. */
export const PROBLEM_CODES = [...TRANSLATION_FAILURE_CODES, "STRUCTURE_CHANGED", "NO_GLOSSARY"] as const;
export type TranslationProblemCode = (typeof PROBLEM_CODES)[number];

const PROBLEM_MEANINGS: Record<TranslationProblemCode, string> = {
  PLACEHOLDER_MISMATCH: "The translation lost, added or changed a placeholder.",
  MARKUP_MISMATCH: "The translation changed a link, code, a component or another part that isn't wording.",
  INVALID_MESSAGE: "The translation isn't a valid message, or its plural forms are wrong for the locale.",
  INVALID_SOURCE_MESSAGE: "The message isn't valid ICU, so it wasn't sent.",
  GLOSSARY_MISMATCH: "A preferred translation or a term to keep was missed: an error or a warning, by the entry's own setting.",
  UNTRANSLATED: "The model returned the text untranslated. If it should stay the same, add its words to Do not translate and publish.",
  BLOCKED_BY_VALIDATOR: "A check refused the translation.",
  INCOMPLETE_REPLY: "The model's reply was incomplete or malformed.",
  OUTPUT_TOO_LONG: "The translation is longer than the model may write in one reply.",
  SEGMENT_TOO_LARGE: "The text and what is sent beside it are too long for one model call.",
  DEADLINE_EXCEEDED: "Time ran out before this text was translated.",
  PROVIDER_ERROR: "The model provider couldn't answer.",
  STRUCTURE_CHANGED: "The translated document no longer has the structure it was sent with, so the locale has no content.",
  NO_GLOSSARY: "A warning: the release has no glossary for this locale, so none was used.",
};

/** Why a request failed although it ran. */
export const RESULT_CODES = ["TRANSLATION_FAILED", "DEADLINE_EXCEEDED", "OUTPUT_TOO_LONG", "INVALID_CONTENT"] as const;
export type TranslationResultCode = (typeof RESULT_CODES)[number];

const RESULT_CODE_MEANINGS: Record<TranslationResultCode, string> = {
  TRANSLATION_FAILED: "No locale has usable text. Each locale's errors say why. Retrying pays for the calls again.",
  DEADLINE_EXCEEDED:
    "Time ran out before any locale had usable text. When error says that the model provider limits how much may be sent to it, or " +
    "that nothing was sent to a model, try again later. Otherwise, or if it keeps happening, send fewer texts or locales at a time.",
  OUTPUT_TOO_LONG: "Every translation is longer than the model may write in one reply. Send shorter texts.",
  INVALID_CONTENT: "No message of the catalog is valid ICU.",
};

// These schemas describe the answers in the API's OpenAPI document, where an `id` is a schema's name, and give them their types.
// Nothing is parsed with them.
export const problemSchema = z
  .object({
    code: openCodes(PROBLEM_CODES, PROBLEM_MEANINGS),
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
  .meta({ id: "TranslationProblem", description: "A problem with one locale's translation." });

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
  .meta({ id: "LocaleTranslation", description: "The translation into one locale." });

export type LocaleTranslation = z.infer<typeof localeSchema>;

const resultSchema = z.object({
  error: z.string().optional().describe("Why the request failed, in words. Set only when no locale has a usable translation."),
  code: openCodes(RESULT_CODES, RESULT_CODE_MEANINGS).optional(),
  status: statusSchema,
  results: z.record(z.string(), localeSchema).describe("By target locale."),
  usage: usageSchema,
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
  .meta({ id: "TranslationAnswer", description: "The answer of a translation that ran." });

/** `replayOf` is the id of the request that made the result, when that was an earlier one with the same `Idempotency-Key`. */
export type TranslationAnswer = Omit<z.infer<typeof answerSchema>, "requestId">;

const PROBLEMS: Partial<Record<TranslationFailureCode, string>> = {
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
};

const problem = (code: TranslationProblemCode, segment: string, details: string[] | undefined): TranslationProblem => ({
  code,
  message: PROBLEMS[code as TranslationFailureCode] ?? "The model provider couldn't answer",
  segment,
  ...(details === undefined ? {} : { details }),
});

/** Why a text failed. A finding of our own check, the only validator, carries its code as `rule`. */
const codesOf = (outcome: Extract<TranslationOutcome, { status: "failed" }>): TranslationProblemCode[] => [
  ...new Set(
    outcome.codes.flatMap((code): TranslationProblemCode[] =>
      code === "BLOCKED_BY_VALIDATOR" && outcome.findings?.length
        ? outcome.findings.map(({ rule }) => (rule as TranslationProblemCode | undefined) ?? code)
        : [code],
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
export function withoutGlossary({ error, code, status, results, usage }: TranslationResult): TranslationResult {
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
  return { error, code, status, results: Object.fromEntries(locales), usage };
}

export function overallStatus(locales: LocaleTranslation[]): TranslationStatus {
  const [first] = locales;
  return first && locales.every(({ status }) => status === first.status) ? first.status : "partial";
}

/** Only when one thing is all that went wrong, and it is in what the caller sent, can the caller fix it. Time can be one of several. */
export function failure(locales: LocaleTranslation[], calls: readonly ProviderCall[]): Pick<TranslationResult, "error" | "code"> {
  const only = (code: string): boolean => locales.every(({ errors }) => errors.every((e) => e.code === code));
  if (only("OUTPUT_TOO_LONG"))
    return { error: "Every translation is longer than the model may write in one reply. Send shorter texts", code: "OUTPUT_TOO_LONG" };
  if (only("INVALID_SOURCE_MESSAGE")) return { error: "No message is valid ICU. Each locale's errors name them", code: "INVALID_CONTENT" };
  if (locales.some(({ errors }) => errors.some((e) => e.code === "DEADLINE_EXCEEDED"))) {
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
