import type { GlossaryEntryFlags } from "@cloudflare/polystella-core";
import {
  ALL_LOCALES,
  ALL_SOURCES,
  type DeploymentModels,
  type DntEntry,
  type Entity,
  type Marker,
  type Person,
  type Readme,
  type Rule,
  INFLECTION_SCOPE,
  SHARED,
  type Scope,
  type Project,
  type Term,
} from "../../src/index.js";
import type { ConstellationOptions } from "../../src/server/index.js";

/** Sample models with made-up prices, so the Models screen has something to show. */
export const MODELS: DeploymentModels = {
  available: [
    { id: "@cf/deepseek-ai/deepseek-v3", label: "DeepSeek", price: { inputPerMillion: 0.27, outputPerMillion: 1.1 } },
    { id: "@cf/openai/gpt-oss-120b", label: "GPT OSS 120B", price: { inputPerMillion: 0.35, outputPerMillion: 0.75 } },
    { id: "@cf/meta/llama-3.3-70b-instruct-fp8-fast", label: "Llama 3.3 70B" },
    { id: "claude-opus-4-7", label: "Claude Opus 4.7" },
  ],
  limits: { maxTokens: 16_384 },
};

/** A made-up Workers AI price list that knows Llama only, so the playground reads prices without a connection. */
export const MODEL_PRICES: ConstellationOptions["modelPrices"] = {
  workersAI: {
    binding: {
      models: async ({ search }) => {
        await new Promise((done) => setTimeout(done, 1500));
        const value = [
          { unit: "per M input tokens", price: 0.29, currency: "USD" },
          { unit: "per M output tokens", price: 2.25, currency: "USD" },
        ];
        return search.includes("llama") ? [{ name: search, properties: [{ property_id: "price", value }] }] : [];
      },
    },
  },
};

const at = (project: string, locale: string, source = ALL_SOURCES): Scope => ({ project, source, locale });
const G = at(SHARED, ALL_LOCALES);
const DE = at(SHARED, "de-DE");
const FR = at(SHARED, "fr-FR");
const JA = at(SHARED, "ja-JP");
const ES = at(SHARED, "es-ES");
const BLOG = at("blog", ALL_LOCALES);
const BLOG_JA = at("blog", "ja-JP");
const WWW = at("www", ALL_LOCALES);
const WWW_APP = at("www", ALL_LOCALES, "app");

const rule = (id: string, ruleId: string, scope: Scope, category: string, instruction: string, extra: Partial<Rule> = {}): Rule => ({
  id,
  ruleId,
  scope,
  category,
  instruction,
  send: "always",
  terms: [],
  pattern: "",
  ...extra,
});

const md = (...lines: string[]): string => lines.join("\n");
const whenPlans = (): Partial<Rule> => ({ send: "contains", terms: ["Free", "Pro", "Business", "Enterprise"] });
const whenProject = (): Partial<Rule> => ({ send: "contains", terms: ["Project"] });
const whenNumbers = (): Partial<Rule> => ({ send: "matches", pattern: "\\d" });
const whenDates = (): Partial<Rule> => ({
  send: "matches",
  pattern:
    "\\b\\d{1,2}:\\d{2}\\b|\\b\\d{1,2}/\\d{1,2}/\\d{2,4}\\b|\\b(January|February|March|April|May|June|July|August|September|October|November|December)\\b",
});

const projectNames = (example: string) =>
  md(
    "Programs and campaigns keep their own name in English. Translate only the generic word “Project” and place it where the target grammar puts it.",
    "",
    `Example: ${example}`,
  );
const doTranslate = (example: string) =>
  md(
    "Names stay in English, but the words around them are translated: verbs, generic descriptions, and feature labels that are not trademarks.",
    "",
    "For example:",
    "",
    `- ${example}`,
  );
const principles = (language: string, locale: string) =>
  `${language} is read in more than one country. Pick words every ${language} reader understands, and when a regional form can't be avoided, use the ${locale} one.`;
const weDo = (locale: string, language: string, extra: { passive?: boolean; tone?: string } = {}) =>
  md(
    `- Make the text read as if it was written in ${language} first.`,
    `- Follow ${locale} conventions for grammar, formatting, and technical writing.`,
    "- Leave names from the Do not translate list in English.",
    `- Use the ${locale} preferred translations whenever a listed term appears.`,
    "- Keep UI labels short and use the wording readers know from everyday software.",
    `- Cut words that ${language} doesn't need.`,
    ...(extra.passive === false ? [] : ["- Prefer active sentences."]),
    `- Keep the tone ${extra.tone ?? "friendly and professional"}, and the level of formality steady from start to finish.`,
  );

// Sections a locale guide shares with Global are inherited from Global instead of copied.
export const RULES: Rule[] = [
  rule(
    "g-about",
    "about",
    G,
    "About Acme",
    "Acme runs a global network and a developer platform. Readers range from students and solo developers to security teams, IT administrators, and executives at large organizations. Many of them read in a second language, so clarity comes first.",
  ),
  rule(
    "g-voice",
    "voice",
    G,
    "Brand voice and tone",
    md(
      "Our writing should sound like a knowledgeable colleague:",
      "",
      "- **Clear**: one idea per sentence, with the main point first.",
      "- **Confident**: say what a product does, without hedging or hype.",
      "- **Warm**: write to a person, not to a market segment.",
      "",
      "Do:",
      "",
      "- Explain hard topics with concrete examples.",
      "- Assume the reader is smart and busy.",
      "- Stay positive about what is possible.",
      "",
      "Avoid:",
      "",
      "- Scare tactics and exaggerated threats.",
      "- Sounding condescending or overly casual.",
      "- Buzzwords that hide the actual meaning.",
    ),
  ),
  rule(
    "g-principles",
    "principles",
    G,
    "General principles",
    "Readers come from many countries, so prefer wording that **travels well**. Each locale layer names the regional variant to use when a choice can't be avoided. Replace culture-bound references, such as sports metaphors, local holidays, and puns, with plain statements.",
  ),
  rule(
    "g-dnt",
    "dnt",
    G,
    "Do not translate",
    "Leave brand names, trademarked product and feature names, open-source project names, and third-party tools exactly as written in the source.",
  ),
  rule(
    "g-translate",
    "translate",
    G,
    "Do translate",
    md(
      "Translate the words around a name: verbs, generic descriptions, and labels that are not trademarks.",
      "",
      "Examples:",
      "",
      "- `Get started with R2`: translate “Get started with”, keep “R2”.",
      "- `Works with React, Vue, and Svelte`: translate “Works with” and “and”, keep the framework names.",
    ),
  ),
  rule(
    "g-projects",
    "projects",
    G,
    "Project names",
    projectNames(
      "Project Lantern → Projekt Lantern (de-DE), Projet Lantern (fr-FR), Proyecto Lantern (es-ES), Lantern プロジェクト (ja-JP), Progetto Lantern (it-IT), Projeto Lantern (pt-BR)",
    ),
    whenProject(),
  ),
  rule(
    "g-plans",
    "plans",
    G,
    "Plan tier names",
    md(
      "- `Free` means “no cost”, so translate it (for example `gratuit`, `gratuito`, `無料`). Inside a longer plan label, reuse the form that label already has in the target language.",
      "- `Pro`, `Business`, and `Enterprise` are plan names: keep them in English.",
      "- Translate the words that connect a plan name to the sentence, such as “plan” or “for” (`offre Pro`, `Business プラン`).",
    ),
    whenPlans(),
  ),
  rule(
    "g-do",
    "we-do",
    G,
    "We do",
    md(
      "- Make the translation read as if it was first written in the target language; restructure sentences when needed.",
      "- Follow the target locale’s conventions for grammar, formatting, and technical writing.",
      "- Leave names from the Do not translate list in English, and use the supplied preferred translations whenever a listed term appears.",
      "- Spell out an uncommon acronym in the target language the first time it appears.",
      "- Speak to the reader directly when the target language allows it.",
      "- Keep UI labels short and use the wording people know from everyday software.",
      "- Cut filler words the target language doesn’t need.",
      "- Prefer active sentences, and keep the tone friendly, professional, and equally formal throughout.",
      "- Put a space between a number and its unit (`5 ms`, `20 GB`), and make it non-breaking so the two never land on separate lines.",
      "- Don’t use em dashes (—). Use a comma, colon, or parentheses instead.",
    ),
  ),
  rule(
    "g-integrity",
    "integrity",
    G,
    "Technical integrity",
    md(
      "- Copy Markdown syntax as it is: links, emphasis, headings, and list markers. Never add a space inside `](`.",
      "- Leave placeholders such as `{count}`, HTML tags, and inline code untouched.",
      "- Keep URLs, file paths, and command-line flags in their source form.",
    ),
  ),
  rule(
    "g-length",
    "length",
    G,
    "Length requirements",
    "Keep translations close to the source length: at most **30% longer** than the English. Shorten the phrasing first; never drop technical detail to make it fit.",
  ),

  rule("de-principles", "principles", DE, "General principles", principles("German", "de-DE")),
  rule("de-translate", "translate", DE, "Do translate", doTranslate("Get started with R2 → Erste Schritte mit R2")),
  rule("de-projects", "projects", DE, "Project names", projectNames("Project Lantern → Projekt Lantern"), whenProject()),
  rule(
    "de-plans",
    "plans",
    DE,
    "Plan tier names",
    md(
      "- Keep all plan names in English, `Free` included: `Free`, `Pro`, `Business`, `Enterprise`.",
      "- Translate only the words around them (for example `R2 im Enterprise-Tarif`).",
    ),
    whenPlans(),
  ),
  rule("de-do", "we-do", DE, "We do", weDo("de-DE", "German", { tone: "clear and professional, never chatty" })),
  rule(
    "de-style",
    "de-style",
    DE,
    "Style",
    md(
      "- Restructure sentences so they read like native German; never translate word for word.",
      "- Use formal address with “Sie”, “Ihr”, and “Ihnen”. **Never** use “du”.",
      "- Use the imperative for instructions (`Klicken Sie auf Speichern`).",
      "- Use the present tense, even when the English uses the future for steps or conditions.",
      "- Prefer the active voice unless the passive is clearly more natural.",
      "- Write complete sentences; avoid telegraphic style in body text.",
      "- Use the German technical term when it is the standard one; otherwise keep the established English term.",
      "- Compound words:",
      "  - With a product name, add a hyphen (`R2-Bucket`, `Acme-Dashboard`).",
      "  - German words only: write as one word (`Netzwerksicherheit`).",
      "  - With a common English loanword: one word (`Cloudspeicher`); with an uncommon one: a hyphen (`Edge-Standort`).",
      "  - Long compounds: add a hyphen where it helps reading (`Zugriffskontroll-Richtlinie`).",
      "- Plural forms of English loanwords end in -ys (`Proxys`), not -ies.",
      "- Use “von” for possessives with product names (`die Funktionen von R2`).",
      "- Use gender-neutral forms where possible: plural forms or participles such as `Mitarbeitende` and `Lesende`.",
    ),
  ),
  rule(
    "de-caps",
    "de-capitalization",
    DE,
    "Capitalization",
    md(
      "- Capitalize nouns and every form of formal “Sie”, as German grammar requires.",
      "- **Don’t** carry English title case into headings: `Managing Your Account` becomes `Konto verwalten`.",
    ),
  ),
  rule(
    "de-abbr",
    "de-abbreviations",
    DE,
    "Abbreviations & acronyms",
    md(
      "- Write acronyms in capitals without periods (`DNS`, `TLS`).",
      "- Spell out an uncommon acronym in parentheses the first time it appears.",
      "- In headings and buttons, write out short forms such as `z. B.` when there is room.",
    ),
  ),
  rule(
    "de-dates",
    "de-dates",
    DE,
    "Date & time",
    md(
      "- Short dates: `TT.MM.JJJJ` (`03.11.2026`).",
      "- Long dates: `3. November 2026`.",
      "- Times use the 24-hour clock followed by “Uhr” (`9:15 Uhr`). Drop `:00` on the full hour (`9 Uhr`).",
    ),
    whenDates(),
  ),
  rule(
    "de-numbers",
    "de-numbers",
    DE,
    "Numbers & currency",
    md(
      "- Use digits for quantities and measurements, including those under ten (`5 GB`).",
      "- Decimal comma and thousands period: `1.250,75`.",
      "- Put a **non-breaking space** between a value and its unit or percent sign (`99,9 %`).",
      "- Ranges take an en dash with spaces (`10 – 20 Sekunden`).",
      "- Currency code after the amount, separated by a non-breaking space (`4,50 USD`).",
    ),
    whenNumbers(),
  ),
  rule(
    "de-punct",
    "de-punctuation",
    DE,
    "Punctuation",
    md(
      "- Use German quotation marks `„…“` in body text and straight quotes for UI labels.",
      "  - Quote a UI label only when it isn’t already styled as bold or code.",
      "- Never use em dashes (—). Use a comma, colon, or parentheses.",
      "- Use exclamation marks sparingly: one per page at most.",
      "- In lists, separate a term from its explanation with a colon.",
    ),
  ),

  rule("fr-principles", "principles", FR, "General principles", principles("French", "fr-FR")),
  rule("fr-translate", "translate", FR, "Do translate", doTranslate("Get started with R2 → Premiers pas avec R2")),
  rule("fr-projects", "projects", FR, "Project names", projectNames("Project Lantern → Projet Lantern"), whenProject()),
  rule(
    "fr-plans",
    "plans",
    FR,
    "Plan tier names",
    md(
      "- Translate `Free` (`gratuit` or `gratuite`, agreeing with the noun). Inside a longer plan label, reuse the French form that label already has.",
      "- Keep `Pro`, `Business`, and `Enterprise` in English.",
      "- Translate the words that link a plan to the sentence (`offre Pro`, `avec l’offre Enterprise`).",
    ),
    whenPlans(),
  ),
  rule("fr-do", "we-do", FR, "We do", weDo("fr-FR", "French")),
  rule(
    "fr-style",
    "fr-style",
    FR,
    "Style",
    md(
      "- Restructure sentences for natural French; never translate word for word.",
      "- Address readers with `vous`.",
      "- Use `nous` for the company; avoid `on`.",
      "- Use sentence case everywhere: body text, headings, and UI labels. Capitalize only the first word and proper nouns.",
      "- Prefer inclusive wording through plural forms and epicene nouns (`les personnes`, `les membres`).",
      "- Avoid optional plural markers such as `serveur(s)`; pick the plural.",
      "- Write words in full (`application`, not `appli`).",
      "- Use the present tense by default, the future only for things that will really happen later, and the passé composé for past events.",
      "- Turn English -ing headings into nouns (`Configuring DNS` → `Configuration du DNS`).",
      "- Prefer definite articles to possessives where French allows it (`Modifiez les paramètres`).",
    ),
  ),
  rule(
    "fr-abbr",
    "fr-abbreviations",
    FR,
    "Abbreviations & acronyms",
    md(
      "- Keep widespread technical acronyms in English (`API`, `TLS`, `CDN`).",
      "- Acronyms don’t change in the plural (`des API`).",
      "- Spell out an uncommon acronym in French the first time it appears.",
      "- In tight UI space, use only standard French abbreviations.",
    ),
  ),
  rule(
    "fr-numbers",
    "fr-numbers",
    FR,
    "Numbers & currency",
    md(
      "- In prose, write zero to nine in words; use digits for measurements and anything with a unit (`3 ms`).",
      "- Decimal comma (`2,5`); group thousands with a non-breaking space (`12 000`).",
      "- Put a non-breaking space between a value and its unit or the percent sign (`50 %`).",
      "- Currency code after the amount, with a non-breaking space (`4,50 USD`).",
    ),
    whenNumbers(),
  ),
  rule(
    "fr-punct",
    "fr-punctuation",
    FR,
    "Punctuation",
    md(
      "- Quote with guillemets `« »` and non-breaking spaces inside them. Straight quotes are fine in code and UI where required.",
      "- Add a non-breaking space before `:`, `;`, `!`, `?`, and `%`.",
      "- No em dashes; use commas, colons, or parentheses.",
      "- Numeric ranges take an en dash without spaces (`10–20`).",
      "- After a colon, continue in lowercase, except after labels such as `Remarque :` or `Attention :`.",
    ),
  ),

  rule("ja-principles", "principles", JA, "General principles", principles("Japanese", "ja-JP")),
  rule("ja-translate", "translate", JA, "Do translate", doTranslate("Get started with R2 → R2 を使ってみる")),
  rule("ja-projects", "projects", JA, "Project names", projectNames("Project Lantern → Lantern プロジェクト"), whenProject()),
  rule(
    "ja-plans",
    "plans",
    JA,
    "Plan tier names",
    md(
      "- Translate `Free` as `無料`. Inside a longer plan label, reuse the Japanese form that label already has.",
      "- Keep `Pro`, `Business`, and `Enterprise` in English.",
      "- Translate only the connecting words, with a half-width space after the plan name (`Pro プラン`).",
    ),
    whenPlans(),
  ),
  rule("ja-do", "we-do", JA, "We do", weDo("ja-JP", "Japanese", { passive: false })),
  rule(
    "ja-style",
    "ja-style",
    JA,
    "Style",
    md(
      "- Rewrite for natural Japanese; never translate word for word.",
      "- Use the polite `です`/`ます` style, without layered honorifics.",
      "- Buttons, menu items, tabs, dialog titles, and headings use noun phrases, not `です`/`ます`.",
      "- Leave out “we” when the sentence works without it. If needed, use `当社` or the company name. **Don’t** use `弊社`.",
      "- Avoid `あなた`. If the reader must be named, use a role such as `ユーザー` or `管理者`, or `お客様` in customer-facing text.",
      "- Make the user the subject; avoid causative `〜させる` forms.",
      "- Prefer a verb (`設定します`) over a noun plus `を行います`.",
      "- Avoid double negatives.",
      "- For requests, use soft forms such as `ご確認ください`.",
      "- Keep the long vowel mark ー at the end of katakana words such as `サーバー` and `ユーザー`.",
      "- Write country and region names in their standard Japanese forms.",
    ),
  ),
  rule(
    "ja-spacing",
    "ja-spacing",
    JA,
    "Spacing",
    md(
      "- No spaces between Japanese characters.",
      "- Put a half-width space between Japanese text and half-width letters or digits (`R2 バケット`).",
      "- No space next to full-width punctuation such as `。`, `、`, `「」`, or `（）`.",
      "- Between half-width characters, space as in English:",
      "  - a space between words and numbers",
      "  - a space before units (`10 GB`)",
      "  - no space inside keyboard shortcuts (`Ctrl+C`)",
    ),
  ),
  rule(
    "ja-abbr",
    "ja-abbreviations",
    JA,
    "Abbreviations & acronyms",
    md(
      "- Keep common acronyms in English (`API`, `CDN`).",
      "- Explain an uncommon acronym once, the first time it appears.",
      "- In tight UI space, use standard Japanese abbreviations.",
    ),
  ),
  rule(
    "ja-dates",
    "ja-dates",
    JA,
    "Date & time",
    md(
      "- Dates: `2026年11月3日`, with no spaces.",
      "  - Metadata and blog headers may use ISO dates (`2026-11-03`).",
      "- Times: 24-hour clock with a half-width colon (`9:15`, `18:30`).",
    ),
    whenDates(),
  ),
  rule(
    "ja-numbers",
    "ja-numbers",
    JA,
    "Numbers & currency",
    md(
      "- Half-width digits, a period for decimals (`2.5`), and a comma for thousands (`12,000`).",
      "- Write prices as the amount followed by the currency code (`4.50 USD`).",
      "- Ranges: `から` in sentences, an en dash in UI text (`10–20`).",
      "- Use kanji numerals only in fixed expressions (`一部`, `一般的`); use Arabic numerals for counts.",
    ),
    whenNumbers(),
  ),
  rule(
    "ja-punct",
    "ja-punctuation",
    JA,
    "Punctuation",
    md(
      "- Use full-width `。` and `、` in Japanese sentences.",
      "- Wrap UI labels in half-width square brackets (`[保存]`), and quoted text or section titles in `「」`.",
      "- Use `『』` for titles of documents and books.",
      "- No em dashes (—).",
    ),
  ),

  rule("es-principles", "principles", ES, "General principles", principles("Spanish", "es-ES")),
  rule("es-translate", "translate", ES, "Do translate", doTranslate("Get started with R2 → Primeros pasos con R2")),
  rule("es-projects", "projects", ES, "Project names", projectNames("Project Lantern → Proyecto Lantern"), whenProject()),
  rule(
    "es-plans",
    "plans",
    ES,
    "Plan tier names",
    md(
      "- Translate `Free` (`gratuito` or `gratuita`). Inside a longer plan label, reuse the Spanish form that label already has.",
      "- Keep `Pro`, `Business`, and `Enterprise` in English.",
      "- Translate the linking words (`el plan Pro`, `con el plan Enterprise`).",
    ),
    whenPlans(),
  ),
  rule("es-do", "we-do", ES, "We do", weDo("es-ES", "Spanish")),
  rule(
    "es-style",
    "es-style",
    ES,
    "Style",
    md(
      "- Restructure sentences for natural Spanish; never translate word for word.",
      "- Address readers informally with `tú`, and `vosotros` for groups.",
      "- Use the imperative for steps (`Selecciona el archivo`) and leave out “por favor”.",
      "- Add articles where Spanish needs them, even when the English has none.",
      "- Prefer **gender-neutral nouns** and plural forms over gendered forms.",
      "- Write words in full (`aplicación`, not `app`).",
      "- Use sentence case for headings, titles, and labels.",
      "- Use the plural when the number is unclear, not forms like `archivo(s)`.",
      "- **Don’t** start headings or commands with a gerund.",
      "- Watch for queísmo and dequeísmo.",
    ),
  ),
  rule(
    "es-abbr",
    "es-abbreviations",
    ES,
    "Abbreviations & acronyms",
    md(
      "- Keep common technical acronyms in English (`API`, `DNS`).",
      "- Acronyms don’t take a plural -s (`las API`).",
      "- An acronym takes the gender of its main noun (`la API`, `el DNS`).",
      "- Spell out an uncommon acronym in parentheses the first time it appears.",
    ),
  ),
  rule(
    "es-dates",
    "es-dates",
    ES,
    "Date & time",
    md(
      "- Short dates: `dd/mm/aaaa` (`03/11/2026`).",
      "- Long dates: `3 de noviembre de 2026`, with the month in lowercase.",
      "- Use an ordinal only for the first day of a month (`1.º de mayo`).",
      "- 24-hour clock (`09:15`, `18:00`).",
    ),
    whenDates(),
  ),
  rule(
    "es-numbers",
    "es-numbers",
    ES,
    "Numbers & currency",
    md(
      "- Four-digit numbers have no separator (`2048`); from five digits, group with a non-breaking space (`12 000`).",
      "- Decimal comma (`2,5`).",
      "- Put a non-breaking space between a value and its unit or percent sign (`50 %`).",
      "- Ranges take a hyphen without spaces (`10-20`).",
      "- Currency code after the amount (`4,50 USD`).",
    ),
    whenNumbers(),
  ),
  rule(
    "es-punct",
    "es-punctuation",
    ES,
    "Punctuation",
    md(
      "- Open questions and exclamations with `¿` and `¡`.",
      "- Put the period after closing quotes and parentheses.",
      "- After a colon, continue in lowercase unless a proper noun follows.",
      "- Never put a comma between subject and verb.",
      "- No em dashes; use commas, colons, or parentheses.",
      "- Use angle quotes `« »` first, and `“ ”` for quotes inside quotes.",
    ),
  ),

  rule(
    "blog-voice",
    "voice",
    BLOG,
    "Brand voice and tone",
    md(
      "Same voice as the rest of our writing, tuned for engineers.",
      "On the Blog, write the way one engineer explains something to another: plain and specific. Keep sentences short. Drop marketing adjectives.",
    ),
  ),
  rule(
    "blog-authors",
    "authors",
    BLOG,
    "Author names",
    "Don’t translate bylines: author names, roles, and team names stay as in the source.",
  ),
  rule(
    "blog-ja-voice",
    "voice",
    BLOG_JA,
    "Brand voice and tone",
    md(
      "Relaxed but polite: plain `です`/`ます`, no keigo.",
      "Using `私たち` is fine in first-person posts, such as letters from leadership.",
    ),
  ),
  rule(
    "www-cta",
    "cta",
    WWW,
    "Calls to action",
    "A call to action fits on one button: 25 characters at most, spaces included. Start with a verb.",
  ),
  rule(
    "app-cta",
    "cta",
    WWW_APP,
    "Calls to action",
    "Dashboard buttons fit 16 characters at most. Use the shortest verb that keeps the meaning.",
  ),

  // Last in the array so it shows last in every view.
  rule(
    "g-doubt",
    "doubt",
    G,
    "When in doubt",
    md(
      "When two rules pull in different directions, decide in this order:",
      "",
      "1. Is it technically correct?",
      "2. Does it sound like us?",
      "3. Does it read naturally?",
      "4. Does it fit the space?",
    ),
  ),
];

const localeReadme = (language: string, locale: string, history: string[]) =>
  md(
    `# Localization style guide: ${language}`,
    "",
    "Start with the Global README. This guide only covers what is different for this language; everything else is inherited from Global.",
    "",
    "## Who it is for",
    `Translators and reviewers working on ${language} (${locale}) content for the Blog and www.`,
    "",
    "## Contact",
    `Email loc-team@example.com with “${locale}” in the subject.`,
    "",
    "## Earlier revisions",
    "",
    ...history.map((h) => `- ${h}`),
  );

const READMES: Readme[] = [
  {
    scope: G,
    body: md(
      "# Localization style guide: Global",
      "",
      "## What this is",
      "The shared style guide for every project and language. Translators, reviewers, and project owners read it to understand why the rules look the way they do.",
      "",
      "## How the layers work",
      "",
      "- The Rules tab holds what the model receives. This README is for people and is never sent to the model.",
      "- Global applies everywhere. Each locale layer adds or overrides rules for one language.",
      "- A project layer (Blog, www) wins over the shared layers, and a locale layer wins over all locales.",
      "- The Rules tab shows which rule wins for any project and locale, so you never have to work it out by hand.",
      "",
      "## Lists",
      "",
      "- Do not translate: names the model must leave in English. Sent with every request.",
      "- Preferred translations: one list per locale.",
      "",
      "## Contact",
      "Questions and suggestions go to loc-team@example.com. For an urgent fix, ask a publisher to review your change the same day.",
      "",
      "## Earlier revisions",
      "",
      "- March 2025 · First shared guide, merged from the per-language notes.",
      "- July 2025 · Added plan tier names and the length limit.",
      "- October 2025 · Moved the lists to their own tabs and removed rules that repeated them.",
    ),
  },
  {
    scope: DE,
    body: localeReadme("German (Germany)", "de-DE", [
      "April 2025 · First version; formal address confirmed with reviewers.",
      "September 2025 · Added compound word and gender-neutral guidance.",
    ]),
  },
  {
    scope: FR,
    body: localeReadme("French (France)", "fr-FR", [
      "May 2025 · First version.",
      "October 2025 · Switched headings and UI labels to sentence case.",
    ]),
  },
  {
    scope: JA,
    body: localeReadme("Japanese (Japan)", "ja-JP", [
      "June 2025 · First version.",
      "October 2025 · Added spacing rules for mixed Japanese and English text.",
    ]),
  },
  { scope: ES, body: localeReadme("Spanish (Spain)", "es-ES", ["May 2025 · First version.", "September 2025 · Moved from usted to tú."]) },
];

const slug = (s: string): string => s.replace(/[^A-Za-z0-9]+/g, "-").replace(/^-|-$/g, "");

const dnt = (term: string, scope: Scope = G, flags: GlossaryEntryFlags = {}): DntEntry => ({
  id: `dnt-${scope.project}-${scope.locale}-${slug(term)}`,
  scope,
  term,
  ...flags,
});

const IGNORE_CASE = { ignoreCase: true };

const DNT: DntEntry[] = [
  ...[
    "Acme",
    "Workers",
    "Workers AI",
    "Workers KV",
    "R2",
    "D1",
    "Durable Objects",
    "Pages",
    "Zero Trust",
    "WARP",
    "Acme WARP",
    "Cache analytics",
    "IDP",
    "PhishNet",
    "API",
    "Magic Transit",
    "Spectrum",
    "Argo Smart Routing",
    "Turnstile",
    "Browser Isolation",
    "Email Security",
    "Load Balancing",
  ].map((t) => dnt(t)),
  // These differ only in capitalisation from a plain entry, so the editor flags them as duplicates.
  ...["Cache Analytics", "IdP", "Phishnet", "Acme Warp"].map((t) => dnt(t, G, IGNORE_CASE)),
  dnt("Asset Management"),
  dnt("Tunnel"),
  dnt("Anycast", DE, { inflections: true, warnOnly: false }),
  dnt("Workers Launchpad", BLOG),
  dnt("Developer Week", BLOG),
  dnt("Birthday Week", BLOG),
];

const MARKERS: Marker[] = [
  { id: "marker-blog-spectrum", scope: BLOG, list: "dnt", key: "Spectrum", state: "off" },
  { id: "marker-app-voice", scope: WWW_APP, list: "rules", key: "voice", state: "off" },
];

const term = (
  locale: string,
  source: string,
  translation: string,
  {
    project = SHARED,
    warning,
    otherTranslations,
    ...flags
  }: { project?: string; warning?: string; otherTranslations?: string[] } & GlossaryEntryFlags = {},
): Term => ({
  id: `term-${project}-${locale}-${slug(source)}`,
  scope: at(project, locale),
  source,
  translation,
  ...(otherTranslations ? { otherTranslations } : {}),
  ...(warning ? { warning } : {}),
  ...flags,
});

const TERMS: Term[] = [
  term("de-DE", "1.1.1.1 for Families", "1.1.1.1 für Familien"),
  term("de-DE", "2-Factor Authentication", "Zwei-Faktor-Authentisierung", {
    warning: "Doesn’t match “Authentication” → “Authentifizierung”",
  }),
  term("de-DE", "Account Compromise", "Kontoübernahme"),
  term("de-DE", "Agent Readiness", "Agent-Readiness"),
  term("de-DE", "AI Context Analysis", "KI-Kontextanalyse"),
  term("de-DE", "Analytics", "Analytics"),
  term("de-DE", "Anycast network", "Anycast-Netzwerk"),
  term("de-DE", "API", "die API"),
  term("de-DE", "API endpoints", "API-Endpunkte"),
  term("de-DE", "Application", "Anwendung", { otherTranslations: ["Applikation"] }),
  term("de-DE", "asset management", "Ressourcenmanagement"),
  term("de-DE", "Authentication", "Authentifizierung"),
  term("de-DE", "data center", "Datencenter", { ignoreCase: true, inflections: true }),
  term("de-DE", "Firewall", "Firewall"),
  term("de-DE", "Load Balancing", "Load Balancing"),
  term("de-DE", "tunnel", "Tunnel"),
  term("de-DE", "blog post", "Blogbeitrag", { project: "blog" }),
  term("ja-JP", "Account Compromise", "アカウントの不正使用"),
  term("ja-JP", "Analytics", "分析"),
  term("ja-JP", "Anycast network", "Anycast ネットワーク"),
  term("ja-JP", "API endpoints", "API エンドポイント"),
  term("ja-JP", "Application", "アプリケーション"),
  term("ja-JP", "data center", "データ センター", { ignoreCase: true, inflections: true }),
  term("ja-JP", "Firewall", "ファイアウォール"),
  term("fr-FR", "Account Compromise", "Compte compromis"),
  term("fr-FR", "Analytics", "Analytics"),
  term("fr-FR", "Anycast network", "Réseau Anycast"),
  term("fr-FR", "API endpoints", "Points de terminaison API"),
  term("fr-FR", "Application", "Application"),
  term("fr-FR", "data center", "centre de données", { ignoreCase: true, inflections: true }),
  term("fr-FR", "Firewall", "Pare-feu"),
  term("fr-FR", "Load Balancing", "Load Balancing"),
  term("es-ES", "Account Compromise", "Compromiso de cuentas"),
  term("es-ES", "Analytics", "Analytics"),
  term("es-ES", "Anycast network", "Red Anycast"),
  term("es-ES", "API endpoints", "Puntos de conexión de la API"),
  term("es-ES", "Application", "Aplicación"),
  term("es-ES", "data center", "centro de datos", { ignoreCase: true, inflections: true }),
  term("es-ES", "Firewall", "Firewall"),
  term("es-ES", "Load Balancing", "Load Balancing"),
];

const PROJECTS: Project[] = [
  {
    id: "blog",
    name: "Blog",
    locales: ["de-DE", "fr-FR", "ja-JP"],
    sourceLocale: "en-US",
    useShared: { rules: true, dnt: true, terms: true },
    sources: [{ id: "default", name: "Default" }],
  },
  {
    id: "www",
    name: "www",
    locales: ["de-DE", "es-ES", "fr-FR", "ja-JP"],
    sourceLocale: "en-US",
    useShared: { rules: true, dnt: true, terms: true },
    sources: [
      { id: "default", name: "Website" },
      { id: "app", name: "Dashboard app", locales: ["de-DE", "ja-JP"] },
    ],
  },
  {
    id: "bookshop",
    name: "Bookshop",
    locales: ["pt-PT", "de-DE"],
    sourceLocale: "en-US",
    useShared: { rules: true, dnt: true, terms: true },
    sources: [
      { id: "default", name: "Help center" },
      { id: "app", name: "Mobile app", locales: ["pt-PT"] },
      { id: "kiosk", name: "In-store kiosk", locales: ["pt-PT"] },
    ],
  },
];

// A small bookshop, so every entry state shows up: inherited, edited, added, off, on, flagged and unpublished.
const BOOK = at("bookshop", ALL_LOCALES);
const BOOK_PT = at("bookshop", "pt-PT");
const BOOK_APP = at("bookshop", ALL_LOCALES, "app");
const BOOK_APP_PT = at("bookshop", "pt-PT", "app");
const BOOK_KIOSK = at("bookshop", ALL_LOCALES, "kiosk");
const BOOK_KIOSK_PT = at("bookshop", "pt-PT", "kiosk");
const SHARED_PT = at(SHARED, "pt-PT");

const BOOKSHOP_RULES: Rule[] = [
  rule("book-tone", "tone", BOOK, "Tone", "Address readers informally and keep sentences short."),
  rule("book-tone-app", "tone", BOOK_APP, "Tone", "Keep labels under four words and drop articles when the grammar allows."),
  rule("book-returns", "returns", BOOK_PT, "Returns", "Say “devolução” for a return and “reembolso” only for money back.", {
    send: "contains",
    terms: ["return", "refund"],
  }),
  rule("book-authors", "authors", BOOK, "Author names", "Never translate or transliterate an author's name."),
];

const BOOKSHOP_DNT: DntEntry[] = [
  { id: "book-dnt-bookshop", scope: BOOK, term: "Bookshop" },
  { id: "book-dnt-club", scope: BOOK, term: "Book Club" },
  { id: "book-dnt-press", scope: BOOK, term: "Pocket Press", ignoreCase: true, inflections: true },
  { id: "book-dnt-basket", scope: BOOK, term: "Basket" },
];

const BOOKSHOP_TERMS: Term[] = [
  { id: "book-term-shared-account", scope: SHARED_PT, source: "account", translation: "conta" },
  { id: "book-term-shared-settings", scope: SHARED_PT, source: "settings", translation: "definições", ignoreCase: true },
  { id: "book-term-account", scope: BOOK_PT, source: "account", translation: "conta de cliente" },
  { id: "book-term-checkout", scope: BOOK_PT, source: "checkout", translation: "finalizar compra" },
  {
    id: "book-term-reader",
    scope: BOOK_PT,
    source: "reader",
    translation: "leitor",
    otherTranslations: ["leitora"],
    ignoreCase: true,
    inflections: true,
  },
  { id: "book-term-wishlist", scope: BOOK_PT, source: "wishlist", translation: "lista de desejos" },
  { id: "book-term-checkout-app", scope: BOOK_APP_PT, source: "checkout", translation: "pagamento" },
  { id: "book-term-basket-app", scope: BOOK_APP_PT, source: "Basket", translation: "Cesto" },
];

const BOOKSHOP_MARKERS: Marker[] = [
  { id: "book-off-reader-kiosk", scope: BOOK_KIOSK_PT, list: "terms", key: "reader", ignoreCase: true, state: "off" },
  { id: "book-off-club-kiosk", scope: BOOK_KIOSK_PT, list: "dnt", key: "Book Club", state: "off" },
  { id: "book-off-returns-kiosk", scope: BOOK_KIOSK_PT, list: "rules", key: "returns", state: "off" },
  { id: "book-off-authors-kiosk", scope: BOOK_KIOSK, list: "rules", key: "authors", state: "off" },
  { id: "book-on-authors-kiosk", scope: BOOK_KIOSK_PT, list: "rules", key: "authors", state: "on" },
];

const BOOKSHOP: Entity[] = [
  ...BOOKSHOP_RULES.map((value): Entity => ({ kind: "rule", value })),
  ...BOOKSHOP_DNT.map((value): Entity => ({ kind: "dnt", value })),
  ...BOOKSHOP_TERMS.map((value): Entity => ({ kind: "term", value })),
  ...BOOKSHOP_MARKERS.map((value): Entity => ({ kind: "marker", value })),
];

const bookshopRule = (id: string): Rule => {
  const found = BOOKSHOP_RULES.find((r) => r.id === id);
  if (!found) throw new Error(`No sample rule ${id}`);
  return found;
};

export const PEOPLE: Person[] = [
  { email: "inger@example.com", name: "Inger", grants: [{ project: "*", source: "*", locale: "*" }] },
  {
    email: "roberta@example.com",
    name: "Roberta",
    grants: [
      { project: SHARED, source: "*", locale: "de-DE" },
      { project: "blog", source: "*", locale: "*" },
      { project: "www", source: "app", locale: "ja-JP" },
    ],
  },
];

const byId = (id: string): Rule => {
  const found = RULES.find((r) => r.id === id);
  if (!found) throw new Error(`No sample rule ${id}`);
  return found;
};
const deNumbers = byId("de-numbers");
const blogVoice = byId("blog-voice");

/** Edits that stay in the draft after seeding, so the publish dialog has something to show. */
export const DRAFTS: { by: string; after: Entity }[] = [
  { by: "inger@example.com", after: { kind: "rule", value: byId("de-plans") } },
  { by: "roberta@example.com", after: { kind: "rule", value: deNumbers } },
  { by: "inger@example.com", after: { kind: "rule", value: blogVoice } },
  // The mobile app turns a term off and the help center rewords one, so Unpublished shows on an off row and on an edit.
  {
    by: "inger@example.com",
    after: {
      kind: "marker",
      value: { id: "book-off-press-app", scope: BOOK_APP_PT, list: "dnt", key: "Pocket Press", ignoreCase: true, state: "off" },
    },
  },
  {
    by: "inger@example.com",
    after: { kind: "term", value: { id: "book-term-wishlist", scope: BOOK_PT, source: "wishlist", translation: "lista de favoritos" } },
  },
];

/** A second publish that rewords what edits and off markers build on, so those are flagged for review. */
export const LATER: Entity[] = [
  {
    kind: "rule",
    value: { ...bookshopRule("book-tone"), instruction: "Address readers informally and keep every sentence under 20 words." },
  },
  {
    kind: "rule",
    value: {
      ...bookshopRule("book-returns"),
      instruction: "Say “devolução” for a return, “troca” for an exchange and “reembolso” only for money back.",
    },
  },
  { kind: "term", value: { id: "book-term-shared-account", scope: SHARED_PT, source: "account", translation: "conta de utilizador" } },
];

/** What the drafted rules looked like before, so their drafts have something to diff against. */
const EARLIER: Rule[] = [
  {
    ...deNumbers,
    instruction: deNumbers.instruction.replace(
      "- Currency code after the amount, separated by a non-breaking space (`4,50 USD`).",
      "- Currency symbol before the amount (`$4,50`).",
    ),
  },
  { ...blogVoice, instruction: blogVoice.instruction.replace(" Keep sentences short. Drop marketing adjectives.", "") },
];

/** Everything seeding publishes as the first release. */
export const PUBLISHED: Entity[] = [
  ...PROJECTS.map((value): Entity => ({ kind: "project", value })),
  ...RULES.filter((r) => r.id !== "de-plans").map((r): Entity => ({ kind: "rule", value: EARLIER.find((e) => e.id === r.id) ?? r })),
  ...DNT.map((value): Entity => ({ kind: "dnt", value })),
  ...TERMS.map((value): Entity => ({ kind: "term", value })),
  ...READMES.map((value): Entity => ({ kind: "readme", value })),
  ...MARKERS.map((value): Entity => ({ kind: "marker", value })),
  {
    kind: "inflection",
    value: {
      language: "es",
      scope: INFLECTION_SCOPE,
      suffixes: [
        ["", "s"],
        ["", "es"],
        ["z", "ces"],
      ],
    },
  },
  ...BOOKSHOP,
];
