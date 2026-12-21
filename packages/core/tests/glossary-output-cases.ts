import type { EMPTY_GLOSSARY, Glossary, GlossaryInflectionRules, translateSegments } from "../src/index.js";

// Shared by the Node and workerd tests, so both runtimes must give the same outcome for every case.

export type OutputCheckOutcome = "pass" | "warn" | "reject";

export interface OutputCheckCase {
  name: string;
  targetLocale: string;
  source: string;
  output: string;
  glossary: Pick<Glossary, "doNotTranslate" | "preferredTranslations">;
  inflectionRules?: GlossaryInflectionRules;
  matchInflections?: boolean;
  expected: OutputCheckOutcome;
}

const inflectingWorkers = { doNotTranslate: [{ term: "Workers", inflections: true, warnOnly: false }], preferredTranslations: {} };

const preferred = (preferredTranslations: Glossary["preferredTranslations"]) => ({ doNotTranslate: [], preferredTranslations });

export const OUTPUT_CHECK_CASES: readonly OutputCheckCase[] = [
  {
    name: "unmasked text: a term only inside inline code",
    targetLocale: "fr",
    source: "Run `edge deploy` to publish",
    output: "Lancez `edge deploy` pour publier",
    glossary: preferred({ edge: "bordure" }),
    expected: "pass",
  },
  {
    name: "unmasked text: a term only in a link target or a bare URL",
    targetLocale: "fr",
    source: "Read the [guide](https://edge.example/start) or https://docs.example/edge",
    output: "Lisez le [guide](https://edge.example/start) ou https://docs.example/edge",
    glossary: preferred({ edge: "bordure" }),
    expected: "pass",
  },
  {
    name: "unmasked text: a term only inside a double-backtick code span",
    targetLocale: "fr",
    source: "Run ``edge `deploy` now`` to publish",
    output: "Lancez ``edge `deploy` now`` pour publier",
    glossary: preferred({ edge: "bordure" }),
    expected: "pass",
  },
  {
    name: "unmasked text: an unclosed backtick leaves the rest as text",
    targetLocale: "fr",
    source: "Run `deploy at the edge",
    output: "Lancez `deploy au bord",
    glossary: preferred({ edge: "bordure" }),
    expected: "reject",
  },
  {
    name: "unmasked text: a term in prose beside inline code",
    targetLocale: "fr",
    source: "Run `edge deploy` at the edge",
    output: "Lancez `edge deploy` au bord",
    glossary: preferred({ edge: "bordure" }),
    expected: "reject",
  },
  {
    name: "unmasked text: a do-not-translate term in prose beside inline code",
    targetLocale: "fr",
    source: "Workers runs `workers deploy`",
    output: "Les travailleurs exécutent `workers deploy`",
    glossary: { doNotTranslate: ["Workers"], preferredTranslations: {} },
    expected: "reject",
  },
  {
    name: "Japanese: a term inside a longer word",
    targetLocale: "ja-JP",
    source: "Open user settings",
    output: "ユーザー設定を開く",
    glossary: preferred({ user: "ユーザー" }),
    expected: "pass",
  },
  {
    name: "Japanese: a missing term",
    targetLocale: "ja-JP",
    source: "Open user settings",
    output: "利用者設定を開く",
    glossary: preferred({ user: "ユーザー" }),
    expected: "reject",
  },
  {
    name: "Thai: a term inside a longer word",
    targetLocale: "th",
    source: "user settings",
    output: "การตั้งค่าผู้ใช้งาน",
    glossary: preferred({ user: "ผู้ใช้" }),
    expected: "pass",
  },
  {
    name: "Korean: a particle after the term",
    targetLocale: "ko-KR",
    source: "Open settings",
    output: "설정을 엽니다",
    glossary: preferred({ settings: "설정" }),
    expected: "pass",
  },
  {
    name: "Korean: the term must start a word",
    targetLocale: "ko-KR",
    source: "Open settings",
    output: "재설정을 엽니다",
    glossary: preferred({ settings: "설정" }),
    expected: "reject",
  },
  {
    name: "Korean: a Latin do-not-translate term with a particle",
    targetLocale: "ko",
    source: "Deploy Workers",
    output: "Workers를 배포하세요",
    glossary: { doNotTranslate: ["Workers"], preferredTranslations: {} },
    expected: "pass",
  },
  {
    name: "Arabic: prefixed small words",
    targetLocale: "ar",
    source: "Read the book",
    output: "اقرأ والكتاب",
    glossary: preferred({ book: "الكتاب" }),
    expected: "pass",
  },
  {
    name: "Arabic: an attached pronoun",
    targetLocale: "ar-EG",
    source: "his book",
    output: "كتابه",
    glossary: preferred({ book: "كتاب" }),
    expected: "pass",
  },
  {
    name: "Arabic: a missing term",
    targetLocale: "ar",
    source: "Read the book",
    output: "اقرأ القلم",
    glossary: preferred({ book: "الكتاب" }),
    expected: "reject",
  },
  {
    name: "Hebrew: a prefixed small word",
    targetLocale: "he-IL",
    source: "and the book",
    output: "והספר",
    glossary: preferred({ book: "ספר" }),
    expected: "pass",
  },
  {
    name: "Hebrew: an attached pronoun",
    targetLocale: "he",
    source: "his book",
    output: "ספרו",
    glossary: preferred({ book: "ספר" }),
    expected: "pass",
  },
  {
    name: "Hebrew: a missing term",
    targetLocale: "he",
    source: "the book",
    output: "העט",
    glossary: preferred({ book: "ספר" }),
    expected: "reject",
  },
  {
    name: "French: whole words only",
    targetLocale: "fr-FR",
    source: "the edge",
    output: "les bordures",
    glossary: preferred({ edge: "bordure" }),
    expected: "reject",
  },
  {
    name: "Portuguese: an irregular form from a words group",
    targetLocale: "pt-BR",
    source: "Go now",
    output: "Vá agora",
    glossary: preferred({ Go: { translation: "Ir", inflections: true, warnOnly: false } }),
    inflectionRules: { pt: { words: [["ir", "vá"]] } },
    expected: "pass",
  },
  {
    name: "Portuguese: no target rules to recognise an inflected form",
    targetLocale: "pt-BR",
    source: "Go now",
    output: "Vá agora",
    glossary: preferred({ Go: { translation: "Ir", inflections: true, warnOnly: false } }),
    expected: "warn",
  },
  {
    name: "Portuguese: target rules that don't cover the form",
    targetLocale: "pt-BR",
    source: "Go now",
    output: "Vá agora",
    glossary: preferred({ Go: { translation: "Ir", inflections: true, warnOnly: false } }),
    inflectionRules: { pt: { suffixes: [["", "s"]] } },
    expected: "reject",
  },
  {
    name: "warnOnly true: a mismatch warns",
    targetLocale: "fr",
    source: "the edge",
    output: "le bord",
    glossary: preferred({ edge: { translation: "bordure", warnOnly: true } }),
    expected: "warn",
  },
  {
    name: "warnOnly false: the same mismatch rejects",
    targetLocale: "fr",
    source: "the edge",
    output: "le bord",
    glossary: preferred({ edge: { translation: "bordure", warnOnly: false } }),
    expected: "reject",
  },
  {
    name: "do not translate: the source spelling must stay",
    targetLocale: "fr",
    source: "Deploy WORKERS today",
    output: "Déployez Workers aujourd'hui",
    glossary: { doNotTranslate: [{ term: "Workers", ignoreCase: true }], preferredTranslations: {} },
    expected: "reject",
  },
  {
    name: "do not translate: the source spelling kept",
    targetLocale: "fr",
    source: "Deploy WORKERS today",
    output: "Déployez WORKERS aujourd'hui",
    glossary: { doNotTranslate: [{ term: "Workers", ignoreCase: true }], preferredTranslations: {} },
    expected: "pass",
  },
  {
    name: "do not translate, inflections on: the exact spelling kept",
    targetLocale: "de",
    source: "Two Workers",
    output: "Zwei Workers",
    glossary: inflectingWorkers,
    inflectionRules: { de: { suffixes: [["s", "n"]] } },
    expected: "pass",
  },
  {
    name: "do not translate, inflections on: only a target-language form rejects",
    targetLocale: "de",
    source: "Two Workers",
    output: "Zwei Workern",
    glossary: inflectingWorkers,
    inflectionRules: { de: { suffixes: [["s", "n"]] } },
    expected: "reject",
  },
  {
    name: "do not translate, inflections off: only a target-language form rejects",
    targetLocale: "de",
    source: "Two Workers",
    output: "Zwei Workern",
    glossary: { doNotTranslate: ["Workers"], preferredTranslations: {} },
    inflectionRules: { de: { suffixes: [["s", "n"]] } },
    expected: "reject",
  },
  {
    name: "preferred translation, inflections on: a target-language form passes",
    targetLocale: "de",
    source: "Two Workers",
    output: "Zwei Arbeitern",
    glossary: preferred({ Workers: { translation: "Arbeiter", inflections: true, warnOnly: false } }),
    inflectionRules: { de: { suffixes: [["", "n"]] } },
    expected: "pass",
  },
  {
    name: "do not translate, ignoreCase and inflections on: only a target-language form rejects",
    targetLocale: "de",
    source: "Two WORKERS",
    output: "Zwei WORKERN",
    glossary: { doNotTranslate: [{ term: "Workers", ignoreCase: true, inflections: true, warnOnly: false }], preferredTranslations: {} },
    inflectionRules: { de: { suffixes: [["s", "n"]] } },
    expected: "reject",
  },
  {
    name: "do not translate, inflections on: no target rules warns",
    targetLocale: "de",
    source: "Two Workers",
    output: "Zwei Workern",
    glossary: inflectingWorkers,
    expected: "warn",
  },
  {
    name: "do not translate: a loose source match warns",
    targetLocale: "fr",
    source: "Accessibility matters",
    output: "L'accessibilité compte",
    glossary: { doNotTranslate: [{ term: "Access", warnOnly: false }], preferredTranslations: {} },
    matchInflections: true,
    expected: "warn",
  },
];

/** Translates `source` with a fake model that always answers `output`, and reports what the output check did. */
export async function outputCheckOutcome(
  check: OutputCheckCase,
  translate: typeof translateSegments,
  empty: typeof EMPTY_GLOSSARY,
): Promise<OutputCheckOutcome> {
  try {
    const result = await translate({
      translator: { modelId: "fake", translate: async () => `@@s@@\n${check.output}` },
      segments: [{ id: "s", text: check.source }],
      glossary: { ...empty, ...check.glossary },
      sourceLocale: "en",
      targetLocale: check.targetLocale,
      ...(check.inflectionRules === undefined ? {} : { inflectionRules: check.inflectionRules }),
      ...(check.matchInflections === undefined ? {} : { matchInflections: check.matchInflections }),
    });
    return [...(result.outcomes?.values() ?? [])].some(({ warnings }) => warnings !== undefined) ? "warn" : "pass";
  } catch (error) {
    if (error instanceof Error && error.message.includes("missed glossary entries")) return "reject";
    throw error;
  }
}
