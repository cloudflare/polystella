// Private to translate-ui: no barrel or package export re-exports this module.
import { readFile } from "node:fs/promises";
import path from "node:path";

import { flattenCatalog, isObject, type IgnoreKey } from "../catalog/flatten.js";

import { DEFAULT_CATALOG_BASE, errorMessage, isNotFound } from "./internal.js";

const CONTEXT_FILE_SUFFIX = ".context.json";

export interface LoadCatalogContextOptions {
  rootDir: string;
  baseDir: string;
  defaultLocale: string;
  /** `catalog.contextFile`; when set it is the only file read, and it must exist. */
  contextFile?: string | undefined;
  ignoreKey?: IgnoreKey | undefined;
}

export interface CatalogContext {
  /** The file read: project-relative with `/` separators, or absolute when outside the project. */
  file: string;
  /** Hints keyed by catalog key, as Core's `messageContext` takes them. */
  hints: Record<string, string>;
}

/**
 * Hints from `catalog.contextFile`, else from `<defaultLocale>.context.json` beside the source catalog;
 * `undefined` when neither applies. Throws when a configured file is missing or a file is malformed.
 */
export async function loadCatalogContext(options: LoadCatalogContextOptions): Promise<CatalogContext | undefined> {
  const configured = options.contextFile;
  const catalogDir = path.resolve(options.rootDir, options.baseDir);
  const filePath =
    configured === undefined
      ? path.join(catalogDir, `${options.defaultLocale}${CONTEXT_FILE_SUFFIX}`)
      : path.resolve(options.rootDir, configured);
  const file = isInside(options.rootDir, filePath) ? path.relative(options.rootDir, filePath).split(path.sep).join("/") : filePath;

  // `i18nLoader()` loads every JSON file in a catalog directory as a locale, except `*.context.json`.
  const catalogDirs = [catalogDir, path.resolve(options.rootDir, DEFAULT_CATALOG_BASE)];
  if (configured !== undefined && !filePath.endsWith(CONTEXT_FILE_SUFFIX) && catalogDirs.some((dir) => isInside(dir, filePath))) {
    throw new Error(
      `[polystella] catalog.contextFile ${file} is in the catalog directory, where it would be loaded as a locale. Name it "*${CONTEXT_FILE_SUFFIX}" or move it out.`,
    );
  }

  let raw: string;
  try {
    raw = await readFile(filePath, "utf8");
  } catch (error) {
    if (!isNotFound(error)) throw new Error(`[polystella] could not read context file ${file}: ${errorMessage(error)}`);
    if (configured === undefined) return undefined;
    throw new Error(`[polystella] catalog.contextFile ${file} does not exist (paths are relative to the project root).`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`[polystella] context file ${file} is not valid JSON: ${errorMessage(error)}`);
  }
  if (!isObject(parsed)) {
    throw new Error(`[polystella] context file ${file} must be a JSON object of hints keyed like the catalog.`);
  }
  try {
    return { file, hints: flattenCatalog(parsed, options.ignoreKey) };
  } catch (error) {
    throw new Error(`[polystella] context file ${file}: ${errorMessage(error).replace(/^\[polystella\] /, "")}`);
  }
}

function isInside(dir: string, file: string): boolean {
  const relative = path.relative(dir, file);
  return relative !== "" && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}
