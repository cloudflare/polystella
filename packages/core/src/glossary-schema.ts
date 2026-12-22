import {
  doNotTranslateTerm,
  entryFlag,
  GLOSSARY_ENTRY_FLAGS,
  glossaryInflectionRulesProblem,
  type DoNotTranslateEntry,
  type Glossary,
  type GlossaryEntryFlags,
  type GlossaryInflectionRules,
  type PreferredTranslation,
  type StyleRule,
  type StyleRuleCondition,
} from "./glossary.js";

/** Every locale's glossary for one project release, fetched in a single request. */
export interface GlossaryBundle {
  project?: string | undefined;
  source?: string | undefined;
  /** Older bundles name the project `site`. */
  site?: string | undefined;
  release?: number | undefined;
  locales: Record<string, Glossary>;
  /** Inflection rules for the languages the bundle uses. Not hashed: the producer moves each affected locale's `version`. */
  inflectionRules?: GlossaryInflectionRules | undefined;
}

/** Validates a parsed bundle; each locale goes through `validateGlossary`. Unknown top-level keys are ignored. */
export function parseGlossaryBundle(raw: unknown, context: string): GlossaryBundle {
  const data = asRecord(raw);
  const issues: string[] = [];
  if (data === undefined) issues.push("  • <root>: Expected object");
  const value = data ?? {};
  const project = optionalNonEmptyString(value.project, "project", issues);
  const source = optionalNonEmptyString(value.source, "source", issues);
  const site = optionalNonEmptyString(value.site, "site", issues);
  const release = value.release;
  if (release !== undefined && (typeof release !== "number" || !Number.isSafeInteger(release) || release < 0)) {
    issues.push("  • release: Expected non-negative integer");
  }
  const locales = asRecord(value.locales);
  if (locales === undefined) issues.push("  • locales: Expected object");
  const inflectionRules = value.inflectionRules;
  const rulesProblem = inflectionRules === undefined ? undefined : glossaryInflectionRulesProblem(inflectionRules);
  if (rulesProblem !== undefined) issues.push(`  • inflectionRules: ${rulesProblem}`);
  if (issues.length > 0) throw new Error(`[polystella] invalid glossary bundle at ${context}:\n${issues.join("\n")}`);

  // fromEntries defines own properties, so a "__proto__" locale stays a plain key.
  const glossaries: Record<string, Glossary> = Object.fromEntries(
    Object.entries(locales ?? {}).map(([locale, entry]) => [locale, validateGlossary(entry, `${context} locale "${locale}"`)]),
  );
  return {
    ...(project === undefined ? {} : { project }),
    ...(source === undefined ? {} : { source }),
    ...(site === undefined ? {} : { site }),
    ...(typeof release === "number" ? { release } : {}),
    locales: glossaries,
    ...(inflectionRules === undefined ? {} : { inflectionRules: inflectionRules as GlossaryInflectionRules }),
  };
}

export function validateGlossary(raw: unknown, context: string): Glossary {
  const data = asRecord(raw);
  const issues: string[] = [];
  if (data === undefined) {
    issues.push("  • <root>: Expected object");
  }

  const value = data ?? {};
  const allowed = new Set(["version", "doNotTranslate", "preferredTranslations", "styleRules", "notes"]);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) issues.push(`  • ${key}: Unrecognized key`);
  }

  const version = optionalString(value.version, "version", issues);
  const notes = optionalString(value.notes, "notes", issues);
  const doNotTranslate = parseDoNotTranslate(value.doNotTranslate, issues);
  const preferredTranslations = parsePreferredTranslations(value.preferredTranslations, issues);
  const styleRules = parseStyleRules(value.styleRules, issues);

  if (issues.length > 0) throw new Error(`[polystella] invalid glossary at ${context}:\n${issues.join("\n")}`);
  return {
    version: version ?? "",
    doNotTranslate,
    preferredTranslations,
    styleRules,
    notes: notes ?? "",
  };
}

function parseStyleRules(value: unknown, issues: string[]): StyleRule[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    issues.push("  • styleRules: Expected array");
    return [];
  }
  const rules: StyleRule[] = [];
  for (let index = 0; index < value.length; index++) {
    const rule = asRecord(value[index]);
    if (rule === undefined) {
      issues.push(`  • styleRules.${index}: Expected object`);
      continue;
    }
    rejectUnrecognizedKeys(rule, ["category", "instruction", "example", "when"], `styleRules.${index}`, issues);
    const category = nonEmptyString(rule.category, `styleRules.${index}.category`, issues);
    const instruction = nonEmptyString(rule.instruction, `styleRules.${index}.instruction`, issues);
    const example = optionalNonEmptyString(rule.example, `styleRules.${index}.example`, issues);
    const when = rule.when === undefined ? undefined : parseStyleRuleCondition(rule.when, `styleRules.${index}.when`, issues);
    if (category !== undefined && instruction !== undefined) {
      rules.push({ category, instruction, ...(example === undefined ? {} : { example }), ...(when === undefined ? {} : { when }) });
    }
  }
  return rules;
}

function parseStyleRuleCondition(value: unknown, path: string, issues: string[]): StyleRuleCondition | undefined {
  const condition = asRecord(value);
  if (condition === undefined || (condition.terms === undefined) === (condition.pattern === undefined)) {
    issues.push(`  • ${path}: Expected an object with either terms or pattern`);
    return undefined;
  }
  rejectUnrecognizedKeys(condition, ["terms", "pattern"], path, issues);
  if (condition.terms !== undefined) {
    const terms = stringArray(condition.terms, `${path}.terms`, issues);
    if (terms.length === 0) {
      if (Array.isArray(condition.terms) && condition.terms.length === 0) issues.push(`  • ${path}.terms: Expected at least one term`);
      return undefined;
    }
    return { terms };
  }
  const pattern = nonEmptyString(condition.pattern, `${path}.pattern`, issues);
  if (pattern === undefined) return undefined;
  try {
    new RegExp(pattern);
  } catch (error) {
    issues.push(`  • ${path}.pattern: ${errorMessage(error)}`);
    return undefined;
  }
  return { pattern };
}

function parseDoNotTranslate(value: unknown, issues: string[]): DoNotTranslateEntry[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    issues.push("  • doNotTranslate: Expected array");
    return [];
  }
  const entries = new Map<string, DoNotTranslateEntry>();
  for (let index = 0; index < value.length; index++) {
    const parsed = parseTermEntry(value[index], "term", `doNotTranslate.${index}`, issues);
    if (parsed === undefined) continue;
    const entry = canonicalTermEntry("term", parsed.text, parsed.flags);
    entries.set(JSON.stringify(entry), entry);
  }
  // Same order as the plain string sort this replaced, so string-only lists keep their hash; ties put the plain string first.
  return [...entries.entries()]
    .sort(([keyA, a], [keyB, b]) => {
      const [termA, termB] = [doNotTranslateTerm(a), doNotTranslateTerm(b)];
      if (termA !== termB) return termA < termB ? -1 : 1;
      return keyA < keyB ? -1 : keyA > keyB ? 1 : 0;
    })
    .map(([, entry]) => entry);
}

function parsePreferredTranslations(value: unknown, issues: string[]): Record<string, PreferredTranslation> {
  if (value === undefined) return {};
  const record = asRecord(value);
  if (record === undefined) {
    issues.push("  • preferredTranslations: Expected object");
    return {};
  }
  const translations: Record<string, PreferredTranslation> = {};
  for (const [source, raw] of Object.entries(record)) {
    const parsed = parseTermEntry(raw, "translation", `preferredTranslations.${source}`, issues);
    if (parsed !== undefined) translations[source] = canonicalTermEntry("translation", parsed.text, parsed.flags);
  }
  return translations;
}

const RENAMED_ENTRY_KEYS = new Map([
  ["matchCase", "replaced by ignoreCase: entries match the exact capitalisation unless ignoreCase is true"],
  ["plurals", "renamed to inflections"],
]);

/**
 * Reads a non-empty string, or an object with the text under `textKey` plus optional boolean `GLOSSARY_ENTRY_FLAGS`.
 * A `translation` may also be a non-empty array of equally approved renderings.
 */
function parseTermEntry(
  value: unknown,
  textKey: "term",
  path: string,
  issues: string[],
): { text: string; flags: GlossaryEntryFlags } | undefined;
function parseTermEntry(
  value: unknown,
  textKey: "translation",
  path: string,
  issues: string[],
): { text: Renderings; flags: GlossaryEntryFlags } | undefined;
function parseTermEntry(
  value: unknown,
  textKey: "term" | "translation",
  path: string,
  issues: string[],
): { text: Renderings; flags: GlossaryEntryFlags } | undefined {
  if (typeof value === "string") {
    const text = nonEmptyString(value, path, issues);
    return text === undefined ? undefined : { text, flags: {} };
  }
  const record = asRecord(value);
  if (record === undefined) {
    issues.push(`  • ${path}: Expected non-empty string or object with ${textKey}`);
    return undefined;
  }
  rejectUnrecognizedKeys(record, [textKey, ...GLOSSARY_ENTRY_FLAGS], path, issues, RENAMED_ENTRY_KEYS);
  const text =
    textKey === "translation" && Array.isArray(record.translation)
      ? nonEmptyStringList(record.translation, `${path}.translation`, issues)
      : nonEmptyString(record[textKey], `${path}.${textKey}`, issues);
  const flags: GlossaryEntryFlags = {};
  let flagsValid = true;
  for (const flag of GLOSSARY_ENTRY_FLAGS) {
    const flagValue = record[flag];
    if (flagValue === undefined) continue;
    if (typeof flagValue === "boolean") flags[flag] = flagValue;
    else {
      issues.push(`  • ${path}.${flag}: Expected boolean`);
      flagsValid = false;
    }
  }
  return text === undefined || !flagsValid ? undefined : { text, flags };
}

type Renderings = string | [string, ...string[]];

/**
 * The one canonical form of a term entry, used by both loading and hashing: the plain string when every flag has its
 * default, otherwise the text plus only the flags that differ, in `GLOSSARY_ENTRY_FLAGS` order. Repeated renderings
 * collapse, and a single one becomes a string, so `[x]` loads and hashes like `x`. Glossaries of plain strings keep old hashes.
 */
export function canonicalTermEntry(textKey: "term", text: string, flags: GlossaryEntryFlags): DoNotTranslateEntry;
export function canonicalTermEntry(textKey: "translation", text: Renderings, flags: GlossaryEntryFlags): PreferredTranslation;
export function canonicalTermEntry(
  textKey: "term" | "translation",
  text: Renderings,
  flags: GlossaryEntryFlags,
): DoNotTranslateEntry | PreferredTranslation {
  const changed: GlossaryEntryFlags = {};
  for (const flag of GLOSSARY_ENTRY_FLAGS) {
    const value = flags[flag];
    // The default given the other flags, since a default may follow another flag.
    if (value !== undefined && value !== entryFlag({ ...flags, [flag]: undefined }, flag)) changed[flag] = value;
  }
  // A Set keeps first occurrences in order, so the first rendering stays first.
  const others = typeof text === "string" ? [] : [...new Set(text)].slice(1);
  const rendering: Renderings = typeof text === "string" ? text : others.length === 0 ? text[0] : [text[0], ...others];
  if (typeof rendering !== "string") return { translation: rendering, ...changed };
  if (Object.keys(changed).length === 0) return rendering;
  return textKey === "term" ? { term: rendering, ...changed } : { translation: rendering, ...changed };
}

export function entryFlags(entry: DoNotTranslateEntry | PreferredTranslation): GlossaryEntryFlags {
  return typeof entry === "string" ? {} : entry;
}

function rejectUnrecognizedKeys(
  record: Record<string, unknown>,
  allowed: readonly string[],
  path: string,
  issues: string[],
  renamed?: ReadonlyMap<string, string>,
): void {
  for (const key of Object.keys(record)) {
    if (allowed.includes(key)) continue;
    const hint = renamed?.get(key);
    issues.push(`  • ${path}.${key}: Unrecognized key${hint === undefined ? "" : `; ${hint}`}`);
  }
}

function optionalString(value: unknown, path: string, issues: string[]): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") {
    issues.push(`  • ${path}: Expected string`);
    return undefined;
  }
  return value;
}

function optionalNonEmptyString(value: unknown, path: string, issues: string[]): string | undefined {
  if (value === undefined) return undefined;
  return nonEmptyString(value, path, issues);
}

function nonEmptyString(value: unknown, path: string, issues: string[]): string | undefined {
  if (typeof value !== "string" || value.length === 0) {
    issues.push(`  • ${path}: Expected non-empty string`);
    return undefined;
  }
  return value;
}

function stringArray(value: unknown, path: string, issues: string[]): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    issues.push(`  • ${path}: Expected array`);
    return [];
  }
  const strings: string[] = [];
  for (let index = 0; index < value.length; index++) {
    const item = nonEmptyString(value[index], `${path}.${index}`, issues);
    if (item !== undefined) strings.push(item);
  }
  return strings;
}

function nonEmptyStringList(value: unknown[], path: string, issues: string[]): [string, ...string[]] | undefined {
  const [first, ...rest] = stringArray(value, path, issues);
  if (value.length === 0) issues.push(`  • ${path}: Expected at least one translation`);
  return first === undefined || rest.length + 1 !== value.length ? undefined : [first, ...rest];
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
