import type { Segment } from "./segment.js";

/** A problem a host's own check found in one translation. */
export interface TranslationFinding {
  /** The segment's id; on the catalog path, the catalog key. */
  id: string;
  /** `"advisory"` keeps the translation and reports the finding; `"blocking"` fails it and retries it with `message` as the correction. */
  severity: "advisory" | "blocking";
  /** What is wrong, written so the model can fix it: a blocking finding's message goes into the retry prompt as written. */
  message: string;
  /** Short name of the check that found it, such as `"banned-words"` or `"max-length"`. */
  rule?: string | undefined;
}

/** What a `TranslationValidator` checks: translations that passed Core's own checks, from one model pass. */
export interface TranslationValidatorInput {
  /** On the catalog path each `segment.id` is the catalog key. `segment.text` is the source. */
  translations: ReadonlyArray<{ segment: Segment; translation: string }>;
  sourceLocale: string;
  targetLocale: string;
  signal?: AbortSignal | undefined;
}

/**
 * A host's own check, such as a banned-word list or a length limit for buttons. It runs after Core's marker,
 * placeholder, message and glossary checks pass and returns findings for problems only. A throw fails the translation call.
 */
export type TranslationValidator = (
  input: TranslationValidatorInput,
) => readonly TranslationFinding[] | Promise<readonly TranslationFinding[]>;

/** Runs `validator` and checks that every finding names a translation it was given and a known severity. */
export async function runTranslationValidator(
  validator: TranslationValidator,
  input: TranslationValidatorInput,
): Promise<TranslationFinding[]> {
  input.signal?.throwIfAborted();
  const findings = await validator(input);
  input.signal?.throwIfAborted();
  const ids = new Set(input.translations.map(({ segment }) => segment.id));
  for (const { id, severity } of findings) {
    if (!ids.has(id)) throw new Error(`[polystella] translation validator returned a finding for "${id}", which it was not given`);
    if (severity !== "advisory" && severity !== "blocking") {
      throw new Error(
        `[polystella] translation validator returned severity "${String(severity)}" for "${id}"; use "advisory" or "blocking"`,
      );
    }
  }
  return [...findings];
}

/** Blocking finding messages per id. */
export function blockingProblems(findings: readonly TranslationFinding[]): Map<string, string[]> {
  const problems = new Map<string, string[]>();
  for (const { id, severity, message } of findings) {
    if (severity === "blocking") problems.set(id, [...(problems.get(id) ?? []), message]);
  }
  return problems;
}
