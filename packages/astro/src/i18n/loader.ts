/**
 * UI-strings content-collection loader and schema.
 *
 * Convention mirrors Starlight: per-locale JSON files at
 * `src/content/i18n/<locale>.json`, each holding a flat
 * `Record<key, translation>` map. Wire up in `src/content.config.ts`:
 *
 *   import { i18nLoader, i18nSchema } from "@cloudflare/polystella-astro/i18n";
 *   const i18n = defineCollection({
 *     loader: i18nLoader(),
 *     schema: i18nSchema(),
 *   });
 *   export const collections = {
 *     ...polystellaCollections({ source: { ... }, locales, defaultLocale }),
 *     i18n,
 *   };
 *
 * The `i18n` collection isn't registered through
 * `polystellaCollections` — its content is hand-authored JSON keyed
 * by locale, no AI step or per-locale sibling needed. The collection
 * name is hard-coded to `"i18n"` to match the Starlight convention.
 *
 * Pure module: tests pass synthetic deps; `./index.ts` feeds Astro's
 * real `glob`.
 */

import { z } from "astro/zod";

import { flattenCatalog } from "@cloudflare/polystella-core/catalog";

import { DEFAULT_CATALOG_BASE, DEFAULT_CATALOG_PATTERN } from "../catalog/constants.js";

/** Relative to project root. */
export const DEFAULT_I18N_BASE = DEFAULT_CATALOG_BASE;

/** Every `**\/*.json` (so `nav/en-US.json` works) except `*.context.json` hint files. */
export const DEFAULT_I18N_PATTERN = DEFAULT_CATALOG_PATTERN;

export interface I18nLoaderOptions {
  /** Default: `./src/content/i18n`. Relative to project root. */
  base?: string;
  /** Default: `**\/!(*.context).json`, every JSON file except `*.context.json` hint files. */
  pattern?: string;
}

/** Injected so `buildI18nLoader` stays testable without `astro/loaders`. */
export type GlobFactory<T = unknown> = (opts: { base: string; pattern: string }) => T;

export interface BuildI18nLoaderDeps<T = unknown> {
  glob: GlobFactory<T>;
}

/**
 * Pure core. Generic over the loader type so the public wrapper
 * (which feeds Astro's real `glob`) propagates Astro's `Loader` type
 * to consumers
 */
export function buildI18nLoader<T>(deps: BuildI18nLoaderDeps<T>, options: I18nLoaderOptions = {}): T {
  const base = options.base ?? DEFAULT_I18N_BASE;
  const pattern = options.pattern ?? DEFAULT_I18N_PATTERN;
  return deps.glob({ base, pattern });
}

/**
 * Schema for a single locale's UI-strings entry. Accepts either a
 * flat `Record<string, string>` or nested groups of strings (with an
 * optional `i18n_group_title` metadata key per group); the transform
 * flattens nested groups to dotted keys so `data` is always a flat
 * `Record<string, string>` and drift detection can compare uniform
 * key sets. Function form (rather than a bare `z.record(...)`) leaves
 * room for future options.
 */
export function i18nSchema() {
  // Empty keys defeat lookup; empty values are valid (intentionally
  // blank labels).
  const nestedRecord: z.ZodType<Record<string, unknown>> = z.lazy(() => z.record(z.string().min(1), z.union([z.string(), nestedRecord])));
  return z.record(z.string().min(1), z.union([z.string(), nestedRecord])).transform((value) => flattenCatalog(value));
}

/** `data` shape for a single i18n entry. */
export type I18nEntryData = Record<string, string>;
