import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { S3mini } from "s3mini";

import { canonicalTermEntry, entryFlags, parseGlossaryBundle, validateGlossary } from "../glossary-schema.js";
import { doNotTranslateTerm, EMPTY_GLOSSARY, type Glossary, type GlossaryInflectionRules, type StyleRule } from "../glossary.js";
import type { Logger } from "../logger.js";
import { parseYaml } from "../parse-yaml.js";

import type { CatalogGlossaryConfig } from "./config.js";
import { errorMessage, isNotFound } from "./internal.js";

export { validateGlossary };

interface LoadGlossariesBaseOptions {
  signal?: AbortSignal | undefined;
  /** Inject a fetch implementation. Mainly for tests. */
  fetch?: typeof fetch | undefined;
  /** Receives bundle details and missing-locale warnings. Defaults to `console`. */
  logger?: Pick<Logger, "info" | "warn"> | undefined;
}

type NonFileGlossaryConfig = Exclude<CatalogGlossaryConfig, { file: string }>;
type GlossaryHostConfig<T> = { locales: ReadonlyArray<string>; glossary?: T | undefined };

export type LoadGlossariesOptions = LoadGlossariesBaseOptions &
  (
    | { config: GlossaryHostConfig<CatalogGlossaryConfig>; projectRoot: URL }
    | { config: GlossaryHostConfig<NonFileGlossaryConfig>; projectRoot?: undefined }
  );

const MAX_GLOSSARY_BYTES = 1024 * 1024;
const MAX_GLOSSARY_BUNDLE_BYTES = 8 * MAX_GLOSSARY_BYTES;
const REQUEST_TIMEOUT_MS = 30_000;
const RETRY_DELAY_MS = 100;

const CONSOLE_LOGGER: Pick<Logger, "info" | "warn"> = {
  info: (message) => console.info(`[polystella] ${message}`),
  warn: (message) => console.warn(`[polystella] ${message}`),
};

class PermanentGlossaryResponseError extends Error {}

export interface LoadedGlossary {
  glossary: Glossary;
  /** The YAML text exactly as read or fetched; absent for inline and bundle glossaries. Never part of the glossary hash. */
  source?: string | undefined;
  /**
   * A bundle's inflection rules with the host's `glossary.inflectionRules` over them, list by list. Set only when the
   * bundle has rules; otherwise use the host's. Never part of the glossary hash.
   */
  inflectionRules?: GlossaryInflectionRules | undefined;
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
  if (config.glossary.bundle !== undefined) return loadGlossaryBundle(config.locales, config.glossary, opts);
  return loadR2Glossaries(config.locales, config.glossary, opts);
}

export function assertSingleGlossarySource(config: CatalogGlossaryConfig): void {
  const count = [config.file, config.inline, config.http, config.r2, config.bundle].filter((source) => source !== undefined).length;
  if (count !== 1) throw new Error("[polystella] glossary must configure exactly one of file, inline, http, r2, or bundle");
}

export function glossarySourceLabel(config: CatalogGlossaryConfig, locale: string): string {
  if (config.file !== undefined) return config.file.replaceAll("{locale}", locale);
  if (config.inline !== undefined) return "<inline>";
  if (config.http !== undefined) return safeHttpLabel(config.http.url.replaceAll("{locale}", encodeURIComponent(locale)));
  if (config.bundle !== undefined) return `${safeHttpLabel(config.bundle.url)}#${locale}`;
  return `r2://${config.r2.bucket}/${config.r2.key.replaceAll("{locale}", locale)}`;
}

async function loadGlossaryBundle(
  locales: ReadonlyArray<string>,
  config: Extract<CatalogGlossaryConfig, { bundle: unknown }>,
  opts: LoadGlossariesOptions,
): Promise<Map<string, LoadedGlossary>> {
  if (config.bundle.url.includes("{locale}")) throw new Error('[polystella] glossary.bundle.url must not contain "{locale}"');
  const url = parseHttpsUrl(config.bundle.url, "glossary.bundle.url");
  const headers = parseHeaders(config.bundle.headers, "glossary.bundle.headers");
  const label = safeHttpLabel(url);
  let raw: string;
  try {
    raw = await fetchHttpGlossary(
      createRequestFetch(opts.fetch ?? fetch, opts.signal),
      url,
      headers,
      label,
      opts.signal,
      MAX_GLOSSARY_BUNDLE_BYTES,
    );
  } catch (error) {
    opts.signal?.throwIfAborted();
    if (error instanceof PermanentGlossaryResponseError) throw error;
    throw new Error(`[polystella] failed to load glossary bundle from ${label}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`[polystella] failed to parse glossary bundle JSON at ${label}: ${errorMessage(error)}`);
  }
  const bundle = parseGlossaryBundle(parsed, label);

  const logger = opts.logger ?? CONSOLE_LOGGER;
  const release = bundle.release === undefined ? "" : `@${bundle.release}`;
  const printable = (text: string): string => text.replace(/\p{Cc}/gu, "");
  const source = bundle.source === undefined ? "" : `/${printable(bundle.source)}`;
  logger.info(`glossary bundle ${printable(bundle.project ?? bundle.site ?? "<unnamed>")}${source}${release} from ${label}`);
  const inflectionRules =
    bundle.inflectionRules === undefined ? undefined : withHostRules(bundle.inflectionRules, config.inflectionRules, logger);
  const result = new Map<string, LoadedGlossary>();
  const missing: string[] = [];
  for (const locale of locales) {
    const glossary = Object.hasOwn(bundle.locales, locale) ? bundle.locales[locale] : undefined;
    if (glossary === undefined) missing.push(locale);
    else result.set(locale, { glossary, ...(inflectionRules === undefined ? {} : { inflectionRules }) });
  }
  if (missing.length > 0) {
    logger.warn(`glossary bundle at ${label} has no glossary for ${missing.join(", ")}; translating without one`);
  }
  return result;
}

/** Host rules over bundle rules, each list replacing the bundle's, as host rules replace the built-in ones. */
function withHostRules(
  bundle: GlossaryInflectionRules,
  host: GlossaryInflectionRules | undefined,
  logger: Pick<Logger, "warn">,
): GlossaryInflectionRules {
  const merged = new Map(Object.entries(bundle));
  for (const [language, rules] of Object.entries(host ?? {})) {
    const fromBundle = merged.get(language);
    const lists = (["suffixes", "words"] as const).filter((list) => rules[list] !== undefined);
    const replaced = lists.filter((list) => fromBundle?.[list] !== undefined);
    if (replaced.length > 0)
      logger.warn(`glossary.inflectionRules replaces the glossary bundle's ${replaced.join(" and ")} for "${language}"`);
    merged.set(language, { ...fromBundle, ...Object.fromEntries(lists.map((list) => [list, rules[list]])) });
  }
  return Object.fromEntries(merged);
}

async function loadHttpGlossaries(
  locales: ReadonlyArray<string>,
  config: Extract<CatalogGlossaryConfig, { http: unknown }>,
  opts: LoadGlossariesOptions,
): Promise<Map<string, LoadedGlossary>> {
  requireLocalePlaceholder(config.http.url, "glossary.http.url");
  const headers = parseHeaders(config.http.headers, "glossary.http.headers");
  const fetchImpl = createRequestFetch(opts.fetch ?? fetch, opts.signal);
  const entries = await Promise.all(
    locales.map(async (locale) => {
      const url = parseHttpsUrl(config.http.url.replaceAll("{locale}", encodeURIComponent(locale)), "glossary.http.url");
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
  maxBytes = MAX_GLOSSARY_BYTES,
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
      return await readLimitedText(response, label, signal, maxBytes);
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

async function readLimitedText(response: Response, context: string, signal?: AbortSignal, maxBytes = MAX_GLOSSARY_BYTES): Promise<string> {
  const declaredLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    await response.body?.cancel();
    throw new PermanentGlossaryResponseError(`[polystella] glossary at ${context} exceeds the ${maxBytes}-byte limit`);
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
      if (total > maxBytes) {
        await reader.cancel();
        throw new PermanentGlossaryResponseError(`[polystella] glossary at ${context} exceeds the ${maxBytes}-byte limit`);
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

function parseHttpsUrl(value: string, field: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`[polystella] ${field} must be a valid HTTPS URL`);
  }
  if (url.protocol !== "https:" || url.username !== "" || url.password !== "") {
    throw new Error(`[polystella] ${field} must be an HTTPS URL without embedded credentials`);
  }
  return url;
}

function parseHeaders(headers: Record<string, string> | undefined, field: string): Headers {
  try {
    return new Headers(headers);
  } catch {
    throw new Error(`[polystella] ${field} contains an invalid header`);
  }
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
        canonicalTermEntry("translation", typeof target === "string" ? target : target.translation, entryFlags(target)),
      ]),
    ),
    styleRules: glossary.styleRules.map(canonicaliseStyleRule),
    notes: glossary.notes,
  });
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}

export const EMPTY_GLOSSARY_HASH: string = hashGlossary(EMPTY_GLOSSARY);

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
