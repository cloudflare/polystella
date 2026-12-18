import type { TranslationFinding, TranslationOutcome } from "../../src/index.js";

interface WithOutcomes {
  outcomes?: ReadonlyMap<string, TranslationOutcome> | undefined;
}

/** Glossary warnings on the translations a result kept, by segment id or catalog key. */
export function keptWarnings({ outcomes }: WithOutcomes): Map<string, string[]> {
  return new Map(
    [...(outcomes ?? [])].flatMap(([id, outcome]): Array<[string, string[]]> =>
      outcome.status === "translated" && outcome.warnings !== undefined ? [[id, outcome.warnings]] : [],
    ),
  );
}

/** Every outcome's validator findings, in outcome order. */
export function outcomeFindings({ outcomes }: WithOutcomes): TranslationFinding[] {
  return [...(outcomes?.values() ?? [])].flatMap(({ findings }) => findings ?? []);
}
