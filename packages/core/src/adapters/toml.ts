import type { Segment } from "../segment.js";
import { parse as parseToml, stringify as stringifyToml } from "smol-toml";

import type { FileAdapter } from "./adapter.js";
import { parsePath, readAtPath, resolveConcretePaths, writeAtPath, type PathSegment } from "./key-paths.js";

export type TomlData = Record<string, unknown>;

export const tomlAdapter: FileAdapter<TomlData> = {
  extensions: [".toml"],

  parse(source) {
    return parseToml(source) as TomlData;
  },

  extractSegments(parsed, _source, options) {
    const segments: Segment[] = [];
    for (const path of resolveConcretePaths({
      parsed,
      sourcePath: options.sourcePath,
      translatableKeys: options.translatableKeys,
    })) {
      const value = readAtPath(parsed, parsePath(path).segments as PathSegment[]);
      if (typeof value === "string" && value.length > 0) segments.push({ id: path, text: value });
    }
    return segments;
  },

  applyTranslations(parsed, _source, translations, options = {}) {
    const output = cloneToml(parsed) as TomlData;
    for (const [id, translation] of translations) {
      writeAtPath(output, parsePath(id).segments as PathSegment[], translation);
    }
    if (options.topLevelAdditions !== undefined) {
      for (const entry of Object.values(output)) {
        if (isTable(entry)) Object.assign(entry, options.topLevelAdditions);
      }
    }
    return stringifyToml(output);
  },
};

function isTable(value: unknown): value is TomlData {
  return value !== null && typeof value === "object" && !Array.isArray(value) && !(value instanceof Date);
}

/** Keeps the parser's own date objects, which know which of TOML's four kinds they are; `structuredClone` makes them plain dates. */
function cloneToml(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(cloneToml);
  return isTable(value) ? Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, cloneToml(entry)])) : value;
}
