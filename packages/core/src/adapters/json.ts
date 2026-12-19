import type { Segment } from "../segment.js";

import type { FileAdapter } from "./adapter.js";
import { parsePath, readAtPath, resolveConcretePaths, writeAtPath, type PathSegment } from "./key-paths.js";
import { matchingKeyPaths } from "./selection.js";

export type JsonData = unknown;

export const jsonAdapter: FileAdapter<JsonData> = {
  extensions: [".json"],

  parse(source) {
    return JSON.parse(source) as JsonData;
  },

  extractSegments(parsed, _source, options) {
    if (matchingKeyPaths(options.sourcePath, options.translatableKeys).length === 0) {
      throw new Error(
        `[polystella] no fields selected for JSON document "${options.sourcePath}": list the key paths to translate, or "**" for every string. A catalog needs no selection: translate it with translateCatalogEntries.`,
      );
    }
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
    let output = structuredClone(parsed) as JsonData;
    for (const [id, translation] of translations) {
      const path = parsePath(id).segments as PathSegment[];
      if (path.length === 0) output = translation;
      else writeAtPath(output, path, translation);
    }
    if (options.topLevelAdditions !== undefined) injectTopLevelAdditions(output, options.topLevelAdditions);
    return JSON.stringify(output, null, 2);
  },
};

function injectTopLevelAdditions(output: JsonData, additions: Record<string, unknown>): void {
  if (output === null || typeof output !== "object") return;
  if (Array.isArray(output)) {
    for (const entry of output) addToEntry(entry, additions);
    return;
  }
  for (const entry of Object.values(output)) addToEntry(entry, additions);
}

function addToEntry(entry: unknown, additions: Record<string, unknown>): void {
  if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return;
  Object.assign(entry, additions);
}
