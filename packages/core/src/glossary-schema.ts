import type { Glossary, StyleRule } from "./glossary.js";

/** Every locale's glossary for one site release, fetched in a single request. */
export interface GlossaryBundle {
  site?: string | undefined;
  release?: number | undefined;
  locales: Record<string, Glossary>;
}

/** Validates a parsed bundle; each locale goes through `validateGlossary`. Unknown top-level keys are ignored. */
export function parseGlossaryBundle(raw: unknown, context: string): GlossaryBundle {
  const data = asRecord(raw);
  const issues: string[] = [];
  if (data === undefined) issues.push("  • <root>: Expected object");
  const value = data ?? {};
  const site = optionalNonEmptyString(value.site, "site", issues);
  const release = value.release;
  if (release !== undefined && (typeof release !== "number" || !Number.isSafeInteger(release) || release < 0)) {
    issues.push("  • release: Expected non-negative integer");
  }
  const locales = asRecord(value.locales);
  if (locales === undefined) issues.push("  • locales: Expected object");
  if (issues.length > 0) throw new Error(`[polystella] invalid glossary bundle at ${context}:\n${issues.join("\n")}`);

  // fromEntries defines own properties, so a "__proto__" locale stays a plain key.
  const glossaries: Record<string, Glossary> = Object.fromEntries(
    Object.entries(locales ?? {}).map(([locale, entry]) => [locale, validateGlossary(entry, `${context} locale "${locale}"`)]),
  );
  return {
    ...(site === undefined ? {} : { site }),
    ...(typeof release === "number" ? { release } : {}),
    locales: glossaries,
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
  const doNotTranslate = stringArray(value.doNotTranslate, "doNotTranslate", issues);
  const preferredTranslations = stringRecord(value.preferredTranslations, "preferredTranslations", issues);
  const styleRules = parseStyleRules(value.styleRules, issues);

  if (issues.length > 0) throw new Error(`[polystella] invalid glossary at ${context}:\n${issues.join("\n")}`);
  return {
    version: version ?? "",
    doNotTranslate: Array.from(new Set(doNotTranslate)).sort(),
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
    for (const key of Object.keys(rule)) {
      if (key !== "category" && key !== "instruction" && key !== "example") {
        issues.push(`  • styleRules.${index}.${key}: Unrecognized key`);
      }
    }
    const category = nonEmptyString(rule.category, `styleRules.${index}.category`, issues);
    const instruction = nonEmptyString(rule.instruction, `styleRules.${index}.instruction`, issues);
    const example = optionalNonEmptyString(rule.example, `styleRules.${index}.example`, issues);
    if (category !== undefined && instruction !== undefined) {
      rules.push({ category, instruction, ...(example === undefined ? {} : { example }) });
    }
  }
  return rules;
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

function stringRecord(value: unknown, path: string, issues: string[]): Record<string, string> {
  if (value === undefined) return {};
  const record = asRecord(value);
  if (record === undefined) {
    issues.push(`  • ${path}: Expected object`);
    return {};
  }
  const strings: Record<string, string> = {};
  for (const [key, entry] of Object.entries(record)) {
    const item = nonEmptyString(entry, `${path}.${key}`, issues);
    if (item !== undefined) strings[key] = item;
  }
  return strings;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}
