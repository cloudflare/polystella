import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { S3mini } from "s3mini";
import { parse as parseYaml } from "yaml";

import {
  doNotTranslateTerm,
  EMPTY_GLOSSARY,
  GLOSSARY_ENTRY_FLAGS,
  preferredTranslationText,
  type DoNotTranslateEntry,
  type Glossary,
  type GlossaryEntryFlags,
  type PreferredTranslation,
  type StyleRule,
  type StyleRuleCondition,
} from "../index.js";

import type { CatalogGlossaryConfig } from "./config.js";

interface LoadGlossariesBaseOptions {
  signal?: AbortSignal | undefined;
  /** Inject a fetch implementation. Mainly for tests. */
  fetch?: typeof fetch | undefined;
}

type NonFileGlossaryConfig = Exclude<CatalogGlossaryConfig, { file: string }>;
type GlossaryHostConfig<T> = { locales: ReadonlyArray<string>; glossary?: T | undefined };

export type LoadGlossariesOptions = LoadGlossariesBaseOptions &
  (
    | { config: GlossaryHostConfig<CatalogGlossaryConfig>; projectRoot: URL }
    | { config: GlossaryHostConfig<NonFileGlossaryConfig>; projectRoot?: undefined }
  );

const MAX_GLOSSARY_BYTES = 1024 * 1024;
const REQUEST_TIMEOUT_MS = 30_000;
const RETRY_DELAY_MS = 100;

class PermanentGlossaryResponseError extends Error {}

export interface LoadedGlossary {
  glossary: Glossary;
  /** The YAML text exactly as read or fetched; absent for inline glossaries. Never part of the glossary hash. */
  source?: string | undefined;
}

export async function loadGlossaries(opts: LoadGlossariesOptions): Promise<Map<string, Glossary>> {
  const loaded = await loadGlossariesWithSources(opts);
  return new Map([...loaded].map(([locale, { glossary }]) => [locale, glossary]));
}

/** Like `loadGlossaries`, keeping each glossary's YAML text for display. */
export async function loadGlossariesWithSources(opts: LoadGlossariesOptions): Promise<Map<string, LoadedGlossary>> {
  const { config, projectRoot } = opts;
  if (config.glossary === undefined) return new Map();
  opts.signal?.throwIfAborted();
  assertSingleGlossarySource(config.glossary);

  const result = new Map<string, LoadedGlossary>();
  if (config.glossary.file !== undefined) {
    const template = config.glossary.file;
    requireLocalePlaceholder(template, "glossary.file");
    if (projectRoot === undefined) throw new Error("[polystella] projectRoot is required for file-based glossaries");
    const projectRootPath = fileURLToPath(projectRoot);
    for (const locale of config.locales) {
      opts.signal?.throwIfAborted();
      const absPath = path.resolve(projectRootPath, template.replaceAll("{locale}", locale));
      let raw: string;
      try {
        raw = await readFile(absPath, "utf8");
      } catch (error) {
        if (isNotFound(error)) continue;
        throw error;
      }
      result.set(locale, { glossary: parseGlossaryYaml(raw, absPath), source: raw });
    }
    return result;
  }

  if (config.glossary.inline !== undefined) {
    for (const [locale, data] of Object.entries(config.glossary.inline)) {
      result.set(locale, { glossary: validateGlossary(data, `inline glossary for locale "${locale}"`) });
    }
    return result;
  }

  if (config.glossary.http !== undefined) return loadHttpGlossaries(config.locales, config.glossary, opts);
  return loadR2Glossaries(config.locales, config.glossary, opts);
}

export function assertSingleGlossarySource(config: CatalogGlossaryConfig): void {
  const count = [config.file, config.inline, config.http, config.r2].filter((source) => source !== undefined).length;
  if (count !== 1) throw new Error("[polystella] glossary must configure exactly one of file, inline, http, or r2");
}

export function glossarySourceLabel(config: CatalogGlossaryConfig, locale: string): string {
  if (config.file !== undefined) return config.file.replaceAll("{locale}", locale);
  if (config.inline !== undefined) return "<inline>";
  if (config.http !== undefined) return safeHttpLabel(config.http.url.replaceAll("{locale}", encodeURIComponent(locale)));
  return `r2://${config.r2.bucket}/${config.r2.key.replaceAll("{locale}", locale)}`;
}

async function loadHttpGlossaries(
  locales: ReadonlyArray<string>,
  config: Extract<CatalogGlossaryConfig, { http: unknown }>,
  opts: LoadGlossariesOptions,
): Promise<Map<string, LoadedGlossary>> {
  requireLocalePlaceholder(config.http.url, "glossary.http.url");
  let headers: Headers;
  try {
    headers = new Headers(config.http.headers);
  } catch {
    throw new Error("[polystella] glossary.http.headers contains an invalid header");
  }
  const fetchImpl = createRequestFetch(opts.fetch ?? fetch, opts.signal);
  const entries = await Promise.all(
    locales.map(async (locale) => {
      const url = parseHttpGlossaryUrl(config.http.url, locale);
      const label = safeHttpLabel(url);
      let raw: string;
      try {
        raw = await fetchHttpGlossary(fetchImpl, url, headers, label, opts.signal);
      } catch (error) {
        opts.signal?.throwIfAborted();
        if (error instanceof PermanentGlossaryResponseError) throw error;
        throw new Error(`[polystella] failed to load glossary for locale "${locale}" from ${label}`);
      }
      return [locale, { glossary: parseGlossaryYaml(raw, label), source: raw }] as const;
    }),
  );
  return new Map(entries);
}

async function loadR2Glossaries(
  locales: ReadonlyArray<string>,
  config: Extract<CatalogGlossaryConfig, { r2: unknown }>,
  opts: LoadGlossariesOptions,
): Promise<Map<string, LoadedGlossary>> {
  requireLocalePlaceholder(config.r2.key, "glossary.r2.key");
  const baseEndpoint = config.r2.endpoint ?? `https://${config.r2.accountId}.r2.cloudflarestorage.com`;
  const endpoint = `${validateR2Endpoint(baseEndpoint)}/${config.r2.bucket}`;
  const s3 = new S3mini({
    accessKeyId: config.r2.accessKeyId,
    secretAccessKey: config.r2.secretAccessKey,
    endpoint,
    region: "auto",
    fetch: createRequestFetch(opts.fetch ?? fetch, opts.signal),
  });
  const entries = await Promise.all(
    locales.map(async (locale) => {
      const key = config.r2.key.replaceAll("{locale}", locale);
      const label = glossarySourceLabel(config, locale);
      let raw: string;
      try {
        raw = await fetchR2Glossary(s3, key, label, opts.signal);
      } catch (error) {
        opts.signal?.throwIfAborted();
        if (error instanceof PermanentGlossaryResponseError) throw error;
        throw new Error(`[polystella] failed to load glossary for locale "${locale}" from ${label}`);
      }
      return [locale, { glossary: parseGlossaryYaml(raw, label), source: raw }] as const;
    }),
  );
  return new Map(entries);
}

async function fetchHttpGlossary(
  fetchImpl: typeof fetch,
  url: URL,
  headers: Headers,
  label: string,
  signal?: AbortSignal,
): Promise<string> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const response = await fetchImpl(url, { headers });
      if (!response.ok) {
        const delayMs = retryDelayMs(response);
        await response.body?.cancel();
        if (isRetriableStatus(response.status) && attempt === 0) {
          await waitForRetry(delayMs, signal);
          continue;
        }
        throw new PermanentGlossaryResponseError(`[polystella] failed to load glossary from ${label}: HTTP ${response.status}`);
      }
      return await readLimitedText(response, label, signal);
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof PermanentGlossaryResponseError) throw error;
      lastError = error;
      if (attempt === 0) await waitForRetry(RETRY_DELAY_MS, signal);
    }
  }
  throw lastError;
}

async function fetchR2Glossary(s3: S3mini, key: string, label: string, signal?: AbortSignal): Promise<string> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const response = await s3.getObjectResponse(key);
      if (response === null) {
        throw new PermanentGlossaryResponseError(`[polystella] failed to load glossary from ${label}: object not found`);
      }
      return await readLimitedText(response, label, signal);
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof PermanentGlossaryResponseError) throw error;
      const status = errorStatus(error);
      if (status !== undefined && !isRetriableStatus(status)) {
        throw new PermanentGlossaryResponseError(`[polystella] failed to load glossary from ${label}: HTTP ${status}`);
      }
      lastError = error;
      if (attempt === 0) await waitForRetry(RETRY_DELAY_MS, signal);
      else if (status !== undefined) {
        throw new PermanentGlossaryResponseError(`[polystella] failed to load glossary from ${label}: HTTP ${status}`);
      }
    }
  }
  throw lastError;
}

function createRequestFetch(fetchImpl: typeof fetch, signal?: AbortSignal): typeof fetch {
  return async (input, init) => fetchImpl(input, { ...init, redirect: "manual", signal: combinedRequestSignal(input, init, signal) });
}

function combinedRequestSignal(input: string | URL | Request, init: RequestInit | undefined, signal: AbortSignal | undefined): AbortSignal {
  const signals = [AbortSignal.timeout(REQUEST_TIMEOUT_MS)];
  if (input instanceof Request) signals.push(input.signal);
  if (init?.signal) signals.push(init.signal);
  if (signal) signals.push(signal);
  return AbortSignal.any(signals);
}

function isRetriableStatus(status: number): boolean {
  return status === 429 || status >= 500;
}

function errorStatus(error: unknown): number | undefined {
  return error !== null && typeof error === "object" && "status" in error && typeof error.status === "number" ? error.status : undefined;
}

function retryDelayMs(response: Response): number {
  const value = response.headers.get("retry-after");
  if (value === null) return RETRY_DELAY_MS;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, REQUEST_TIMEOUT_MS);
  const date = Date.parse(value);
  return Number.isNaN(date) ? RETRY_DELAY_MS : Math.min(Math.max(date - Date.now(), 0), REQUEST_TIMEOUT_MS);
}

async function waitForRetry(delayMs: number, signal?: AbortSignal): Promise<void> {
  if (signal === undefined) await sleep(delayMs);
  else await sleep(delayMs, undefined, { signal });
}

async function readLimitedText(response: Response, context: string, signal?: AbortSignal): Promise<string> {
  const declaredLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > MAX_GLOSSARY_BYTES) {
    await response.body?.cancel();
    throw new PermanentGlossaryResponseError(`[polystella] glossary at ${context} exceeds the ${MAX_GLOSSARY_BYTES}-byte limit`);
  }
  if (response.body === null) return "";

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      signal?.throwIfAborted();
      const chunk = await reader.read();
      if (chunk.done) break;
      total += chunk.value.byteLength;
      if (total > MAX_GLOSSARY_BYTES) {
        await reader.cancel();
        throw new PermanentGlossaryResponseError(`[polystella] glossary at ${context} exceeds the ${MAX_GLOSSARY_BYTES}-byte limit`);
      }
      chunks.push(chunk.value);
    }
  } finally {
    reader.releaseLock();
  }

  const body = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(body);
}

function parseGlossaryYaml(raw: string, context: string): Glossary {
  let parsed: unknown;
  try {
    parsed = parseYaml(raw);
  } catch (error) {
    throw new Error(`[polystella] failed to parse glossary YAML at ${context}: ${errorMessage(error)}`);
  }
  return validateGlossary(parsed ?? {}, context);
}

function requireLocalePlaceholder(template: string, field: string): void {
  if (!template.includes("{locale}")) throw new Error(`[polystella] ${field} must contain the "{locale}" placeholder`);
}

function parseHttpGlossaryUrl(template: string, locale: string): URL {
  let url: URL;
  try {
    url = new URL(template.replaceAll("{locale}", encodeURIComponent(locale)));
  } catch {
    throw new Error("[polystella] glossary.http.url must be a valid HTTPS URL");
  }
  if (url.protocol !== "https:" || url.username !== "" || url.password !== "") {
    throw new Error("[polystella] glossary.http.url must be an HTTPS URL without embedded credentials");
  }
  return url;
}

function safeHttpLabel(value: string | URL): string {
  try {
    const url = new URL(value);
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    return url.toString();
  } catch {
    return "<http glossary>";
  }
}

function validateR2Endpoint(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("[polystella] glossary.r2.endpoint must be a valid URL");
  }
  const loopback = url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";
  if ((url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) || url.username !== "" || url.password !== "") {
    throw new Error("[polystella] glossary.r2.endpoint must use HTTPS (HTTP is allowed only for loopback testing)");
  }
  if (url.search !== "" || url.hash !== "") throw new Error("[polystella] glossary.r2.endpoint must not contain a query or fragment");
  return url.toString().replace(/\/$/, "");
}

export function hashGlossary(glossary: Glossary): string {
  const canonical = JSON.stringify({
    version: glossary.version,
    doNotTranslate: glossary.doNotTranslate.map((entry) => canonicalTermEntry("term", doNotTranslateTerm(entry), entryFlags(entry))),
    preferredTranslations: Object.fromEntries(
      Object.entries(sortedRecord(glossary.preferredTranslations)).map(([source, target]) => [
        source,
        canonicalTermEntry("translation", preferredTranslationText(target), entryFlags(target)),
      ]),
    ),
    styleRules: glossary.styleRules.map(canonicaliseStyleRule),
    notes: glossary.notes,
  });
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}

export const EMPTY_GLOSSARY_HASH: string = hashGlossary(EMPTY_GLOSSARY);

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

/** Reads a non-empty string, or an object with the text under `textKey` plus optional boolean `GLOSSARY_ENTRY_FLAGS`. */
function parseTermEntry(
  value: unknown,
  textKey: "term" | "translation",
  path: string,
  issues: string[],
): { text: string; flags: GlossaryEntryFlags } | undefined {
  if (typeof value === "string") {
    const text = nonEmptyString(value, path, issues);
    return text === undefined ? undefined : { text, flags: {} };
  }
  const record = asRecord(value);
  if (record === undefined) {
    issues.push(`  • ${path}: Expected non-empty string or object with ${textKey}`);
    return undefined;
  }
  rejectUnrecognizedKeys(record, [textKey, ...GLOSSARY_ENTRY_FLAGS], path, issues);
  const text = nonEmptyString(record[textKey], `${path}.${textKey}`, issues);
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

/**
 * The one canonical form of a term entry, used by both loading and hashing: the plain string when no flag is on,
 * otherwise the text plus only the flags that are on, in `GLOSSARY_ENTRY_FLAGS` order. Keeps old hashes stable.
 */
function canonicalTermEntry(textKey: "term", text: string, flags: GlossaryEntryFlags): DoNotTranslateEntry;
function canonicalTermEntry(textKey: "translation", text: string, flags: GlossaryEntryFlags): PreferredTranslation;
function canonicalTermEntry(
  textKey: "term" | "translation",
  text: string,
  flags: GlossaryEntryFlags,
): DoNotTranslateEntry | PreferredTranslation {
  const on: GlossaryEntryFlags = {};
  for (const flag of GLOSSARY_ENTRY_FLAGS) if (flags[flag] === true) on[flag] = true;
  if (Object.keys(on).length === 0) return text;
  return textKey === "term" ? { term: text, ...on } : { translation: text, ...on };
}

function entryFlags(entry: DoNotTranslateEntry | PreferredTranslation): GlossaryEntryFlags {
  return typeof entry === "string" ? {} : entry;
}

function rejectUnrecognizedKeys(record: Record<string, unknown>, allowed: readonly string[], path: string, issues: string[]): void {
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) issues.push(`  • ${path}.${key}: Unrecognized key`);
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

function canonicaliseStyleRule(rule: StyleRule): StyleRule {
  const { when } = rule;
  return {
    category: rule.category,
    instruction: rule.instruction,
    ...(rule.example === undefined ? {} : { example: rule.example }),
    ...(when === undefined ? {} : { when: "terms" in when ? { terms: when.terms } : { pattern: when.pattern } }),
  };
}

function sortedRecord<T>(record: Record<string, T>): Record<string, T> {
  return Object.fromEntries(Object.entries(record).sort(([a], [b]) => a.localeCompare(b)));
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function isNotFound(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
