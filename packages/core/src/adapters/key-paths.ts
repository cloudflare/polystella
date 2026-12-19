import { matchingKeyPaths } from "./selection.js";

export type PathSegment = string | number;

const FORBIDDEN_SEGMENT_NAMES = new Set(["__proto__", "prototype", "constructor"]);
/** The document itself, such as a JSON document that is one string. */
const ROOT_PATH = ".";
// Symbols, so a quoted key named "*" or "**" never reads as a wildcard.
const ANY_CHILD = Symbol("*");
const EVERY_STRING = Symbol("**");
type PathToken = PathSegment | typeof ANY_CHILD | typeof EVERY_STRING;

/**
 * `a.b`, `items[0]`, `*` or `[*]` for every child, a last `**` for every string below,
 * `["a.b"]` for a key containing a dot, and `.` for the document itself.
 */
export function parsePath(path: string): { segments: (PathSegment | "*")[]; hasWildcard: boolean } {
  const { tokens } = tokenizePath(path);
  return {
    segments: tokens.map((token) => (token === ANY_CHILD ? "*" : token === EVERY_STRING ? "**" : token)),
    hasWildcard: tokens.some(isWildcard),
  };
}

function tokenizePath(path: string): { tokens: PathToken[]; quoted: boolean } {
  if (path.length === 0) throw new Error(`[polystella] empty key path is invalid`);
  if (path === ROOT_PATH) return { tokens: [], quoted: false };
  const tokens: PathToken[] = [];
  let quoted = false;
  let index = 0;

  while (index < path.length) {
    if (path[index] === ".") {
      throw new Error(`[polystella] malformed key path "${path}": unexpected "." at index ${index}`);
    }
    if (path[index] === "[") {
      let closeIndex: number;
      if (path[index + 1] === '"') {
        closeIndex = closingQuoteIndex(path, index + 2) + 1;
        if (closeIndex === 0 || path[closeIndex] !== "]") {
          throw new Error(`[polystella] malformed key path "${path}": unclosed quoted key at index ${index}`);
        }
        const key = parseQuotedKey(path.slice(index + 1, closeIndex), path);
        assertSafeSegment(key, path);
        tokens.push(key);
        quoted = true;
      } else {
        closeIndex = path.indexOf("]", index);
        if (closeIndex === -1) {
          throw new Error(`[polystella] malformed key path "${path}": unclosed "[" at index ${index}`);
        }
        const inner = path.slice(index + 1, closeIndex);
        if (inner === "*") {
          tokens.push(ANY_CHILD);
        } else if (/^\d+$/.test(inner)) {
          tokens.push(Number(inner));
        } else {
          throw new Error(
            `[polystella] malformed key path "${path}": "[${inner}]" must be a non-negative integer or "*", or a quoted key such as ["a.b"]`,
          );
        }
      }
      index = closeIndex + 1;
      if (index < path.length && path[index] !== "[") {
        if (path[index] !== ".") {
          throw new Error(`[polystella] malformed key path "${path}": expected "." or "[" after "]" at index ${index}`);
        }
        if (++index === path.length) throw new Error(`[polystella] malformed key path "${path}": trailing "."`);
      }
      continue;
    }

    let end = index;
    while (end < path.length && path[end] !== "." && path[end] !== "[") end++;
    const key = path.slice(index, end);
    if (key.length === 0) {
      throw new Error(`[polystella] malformed key path "${path}": empty segment near index ${index}`);
    }
    if (key === "*") {
      tokens.push(ANY_CHILD);
    } else if (key === "**") {
      tokens.push(EVERY_STRING);
    } else {
      assertSafeSegment(key, path);
      tokens.push(key);
    }
    index = end;
    if (index < path.length && path[index] === ".") {
      index++;
      if (index === path.length) throw new Error(`[polystella] malformed key path "${path}": trailing "."`);
    }
  }

  const everyString = tokens.indexOf(EVERY_STRING);
  if (everyString !== -1 && everyString !== tokens.length - 1) {
    throw new Error(`[polystella] malformed key path "${path}": "**" must be the last segment`);
  }
  return { tokens, quoted };
}

function closingQuoteIndex(path: string, start: number): number {
  for (let index = start; index < path.length; index++) {
    if (path[index] === "\\") index++;
    else if (path[index] === '"') return index;
  }
  return -1;
}

function parseQuotedKey(literal: string, path: string): string {
  try {
    return JSON.parse(literal) as string;
  } catch {
    throw new Error(`[polystella] malformed key path "${path}": ${literal} is not a valid JSON string`);
  }
}

export function formatPath(segments: readonly PathSegment[]): string {
  let output = "";
  for (let index = 0; index < segments.length; index++) {
    const segment = segments[index];
    if (segment === undefined) continue;
    output += typeof segment === "number" ? `[${segment}]` : index === 0 ? segment : `.${segment}`;
  }
  return output;
}

/** Like `formatPath`, but quotes any key that would not read back as itself, so the path round-trips through `parsePath`. */
function formatQuotedPath(segments: readonly PathSegment[]): string {
  if (segments.length === 0) return ROOT_PATH;
  let output = "";
  for (const segment of segments) {
    if (typeof segment === "number") output += `[${segment}]`;
    // `@` is escaped too: a segment id can't contain the `@@` marker character.
    else if (needsQuotes(segment)) output += `[${JSON.stringify(segment).replaceAll("@", "\\u0040")}]`;
    else output += output.length === 0 ? segment : `.${segment}`;
  }
  return output;
}

function needsQuotes(key: string): boolean {
  return key.length === 0 || key === "*" || key === "**" || key.trim() !== key || /[.[\]@\p{Cc}]/u.test(key);
}

export function expandPath(path: string, data: unknown): string[] {
  const { tokens, quoted } = tokenizePath(path);
  const concrete = tokens.filter((token): token is PathSegment => !isWildcard(token));
  if (concrete.length === tokens.length) return [quoted ? formatQuotedPath(concrete) : path];
  const expanded = expandTokens(tokens, data, []);
  // Rules without the newer syntax keep their exact concrete paths, which feed Astro's cache key.
  if (!quoted && !tokens.includes(EVERY_STRING)) return expanded.map(formatPath);
  // `parsePath` rejects reserved names, so newer rules leave fields under them untranslated instead of failing the document.
  return expanded.filter((segments) => !segments.some((segment) => FORBIDDEN_SEGMENT_NAMES.has(String(segment)))).map(formatQuotedPath);
}

/** True for a rule using `**` or a quoted key, whose concrete paths come out quoted. */
function usesQuotedForm(rule: string): boolean {
  const { tokens, quoted } = tokenizePath(rule);
  return quoted || tokens.includes(EVERY_STRING);
}

export function readAtPath(node: unknown, segments: readonly PathSegment[]): unknown {
  let current = node;
  for (const segment of segments) {
    if (current === null || current === undefined) return undefined;
    if (typeof segment === "number") {
      if (!Array.isArray(current)) return undefined;
      current = current[segment];
    } else {
      if (typeof current !== "object" || !Object.hasOwn(current, segment)) return undefined;
      current = (current as Record<string, unknown>)[segment];
    }
  }
  return current;
}

export function writeAtPath(node: unknown, segments: readonly PathSegment[], value: unknown): void {
  if (segments.length === 0) throw new Error(`[polystella] cannot write at empty path`);
  let current = node;
  for (let index = 0; index < segments.length - 1; index++) {
    const segment = segments[index];
    if (segment === undefined) continue;
    if (current === null || current === undefined) {
      throw new Error(`[polystella] cannot write at ${formatPath(segments)}: parent is null/undefined at segment ${index}`);
    }
    if (typeof segment === "number") {
      if (!Array.isArray(current)) {
        throw new Error(`[polystella] cannot write at ${formatPath(segments)}: expected array at segment ${index}, got ${typeof current}`);
      }
      current = current[segment];
    } else {
      if (typeof current !== "object") {
        throw new Error(`[polystella] cannot write at ${formatPath(segments)}: expected object at segment ${index}, got ${typeof current}`);
      }
      current = Object.hasOwn(current, segment) ? (current as Record<string, unknown>)[segment] : undefined;
    }
  }

  const last = segments.at(-1);
  if (last === undefined) throw new Error(`[polystella] cannot write at empty path`);
  if (current === null || current === undefined) {
    throw new Error(`[polystella] cannot write at ${formatPath(segments)}: terminal parent is null/undefined`);
  }
  if (typeof last === "number") {
    if (!Array.isArray(current)) {
      throw new Error(`[polystella] cannot write at ${formatPath(segments)}: expected array as terminal parent`);
    }
    current[last] = value;
  } else {
    if (typeof current !== "object") {
      throw new Error(`[polystella] cannot write at ${formatPath(segments)}: expected object as terminal parent`);
    }
    if (FORBIDDEN_SEGMENT_NAMES.has(last)) {
      throw new Error(`[polystella] cannot write at ${formatPath(segments)}: terminal segment "${last}" is reserved (prototype-chain).`);
    }
    (current as Record<string, unknown>)[last] = value;
  }
}

export function resolveConcretePaths(options: {
  parsed: unknown;
  sourcePath: string;
  translatableKeys: Record<string, string[]>;
}): string[] {
  const rules = matchingKeyPaths(options.sourcePath, options.translatableKeys);
  // With a newer rule in play one field can come back in two spellings, so compare the fields themselves.
  const byField = rules.some(usesQuotedForm);
  const concrete: string[] = [];
  const seen = new Set<string>();
  for (const rule of rules) {
    for (const expanded of expandPath(rule, options.parsed)) {
      const field = byField ? formatQuotedPath(parsePath(expanded).segments) : expanded;
      if (seen.has(field)) continue;
      seen.add(field);
      concrete.push(expanded);
    }
  }
  return concrete;
}

function assertSafeSegment(segment: string, path: string): void {
  if (FORBIDDEN_SEGMENT_NAMES.has(segment)) {
    throw new Error(
      `[polystella] key path "${path}" contains reserved segment "${segment}". ` +
        `Segments named __proto__, prototype, or constructor are rejected because they traverse the JavaScript prototype chain.`,
    );
  }
}

function isWildcard(token: PathToken): token is typeof ANY_CHILD | typeof EVERY_STRING {
  return token === ANY_CHILD || token === EVERY_STRING;
}

function expandTokens(tokens: readonly PathToken[], node: unknown, path: PathSegment[]): PathSegment[][] {
  if (tokens.length === 0) return [path];
  const [head, ...rest] = tokens;
  if (head === EVERY_STRING) return stringLeaves(node, path);
  if (head === ANY_CHILD) {
    if (node === null || node === undefined) return [];
    if (Array.isArray(node)) {
      return node.flatMap((entry, index) => expandTokens(rest, entry, [...path, index]));
    }
    if (typeof node === "object") {
      return Object.keys(node).flatMap((key) => expandTokens(rest, (node as Record<string, unknown>)[key], [...path, key]));
    }
    return [];
  }
  if (head === undefined) return [path];
  if (node === null || node === undefined) {
    return [[...path, head, ...rest.filter((token): token is PathSegment => !isWildcard(token))]];
  }
  if (typeof head === "number") {
    return Array.isArray(node) ? expandTokens(rest, node[head], [...path, head]) : [];
  }
  if (typeof node !== "object" || !Object.hasOwn(node, head)) return [];
  return expandTokens(rest, (node as Record<string, unknown>)[head], [...path, head]);
}

function stringLeaves(node: unknown, path: PathSegment[]): PathSegment[][] {
  if (typeof node === "string") return [path];
  if (Array.isArray(node)) return node.flatMap((entry, index) => stringLeaves(entry, [...path, index]));
  if (node === null || typeof node !== "object") return [];
  return Object.entries(node).flatMap(([key, value]) => stringLeaves(value, [...path, key]));
}
