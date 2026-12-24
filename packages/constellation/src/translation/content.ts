import type { Segment } from "@cloudflare/polystella-core";
import {
  type FileAdapter,
  expandPath,
  jsonAdapter,
  markdownAdapter,
  parsePath,
  readAtPath,
  tomlAdapter,
  yamlAdapter,
} from "@cloudflare/polystella-core/adapters";
import { type ContentFormat, type MessageSyntax, hasFrontMatter } from "../model.js";
import { TranslationRequestError, cut } from "./request.js";
import { hasMarkerLine, splitParagraphs } from "./text.js";

type DocumentFormat = Exclude<ContentFormat, "text" | "catalog">;

/** One message of a catalog. `key` is its dotted path, unique in the catalog. */
export interface CatalogMessage {
  key: string;
  source: string;
}

/** Content that was read and found to hold at least one text to translate. */
export type ReadContent =
  | { format: "text"; text: string }
  | {
      format: "catalog";
      messageSyntax: MessageSyntax;
      content: Record<string, unknown>;
      /** Every message that isn't blank, in catalog order. */
      messages: CatalogMessage[];
    }
  | {
      format: DocumentFormat;
      /** Writes translations back: `applyTranslations(parsed, text, translations, { sourcePath })`. */
      adapter: FileAdapter;
      parsed: unknown;
      /** The content without a byte order mark; empty for JSON, which arrives parsed and whose adapter never reads it. */
      text: string;
      /** Tells the Markdown adapter whether it reads MDX. */
      sourcePath: string;
      segments: Segment[];
    };

// Typed alike, because each one only ever gets what its own `parse` returned.
const ADAPTERS = {
  json: jsonAdapter,
  yaml: yamlAdapter,
  toml: tomlAdapter,
  markdown: markdownAdapter,
  mdx: markdownAdapter,
} as Record<DocumentFormat, FileAdapter>;
const FORMAT_NAMES: Record<DocumentFormat, string> = { json: "JSON", yaml: "YAML", toml: "TOML", markdown: "Markdown", mdx: "MDX" };
/** Key names Core's paths can't address. */
const RESERVED_KEYS = ["__proto__", "prototype", "constructor"];

const invalid = (message: string): never => {
  throw new TranslationRequestError("INVALID_CONTENT", message);
};

const refuseField = (message: string): never => {
  throw new TranslationRequestError("INVALID_FIELDS", message);
};

const isBlank = (text: string): boolean => text.trim() === "";
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

const requireText = (content: unknown, format: ContentFormat): string =>
  typeof content === "string" ? content : invalid(`content must be a string when the format is ${format}`);

function requireSomething<T>(texts: T[]): T[] {
  if (texts.length === 0) throw new TranslationRequestError("NOTHING_TO_TRANSLATE", "The content has no text to translate");
  return texts;
}

/** `fields` are checked key paths; each format reads only the settings it has. */
export function readContent(
  format: ContentFormat,
  content: unknown,
  { fields, messageSyntax }: { fields: string[]; messageSyntax: MessageSyntax },
): ReadContent {
  if (format === "text") {
    const text = requireText(content, format);
    requireSomething(isBlank(text) ? [] : [text]);
    // As sent: cutting the spaces around a paragraph can put a marker at the start of its line.
    if (splitParagraphs(text).paragraphs.some(hasMarkerLine))
      invalid(
        "content has a line that starts and ends with @@, such as the diff header @@ -1,3 +1,3 @@. That form is reserved, so change or remove the line",
      );
    return { format, text };
  }
  if (format === "catalog") {
    if (!isObject(content)) return invalid("content must be an object of messages when the format is catalog");
    return { format, messageSyntax, content, messages: requireSomething(catalogMessages(content)) };
  }
  return readDocument(format, content, fields);
}

/** A loop, not recursion, so deep nesting can't overflow the stack. */
function catalogMessages(catalog: Record<string, unknown>): CatalogMessage[] {
  const messages: CatalogMessage[] = [];
  const seen = new Set<string>();
  const pending = Object.entries(catalog).reverse();
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    const [key, value] = next;
    if (isObject(value)) {
      for (const [child, inner] of Object.entries(value).reverse()) pending.push([`${key}.${child}`, inner]);
      continue;
    }
    if (typeof value !== "string") return invalid(`content: the message "${cut(key)}" must be a string or a group of messages`);
    if (seen.has(key)) invalid(`content has two messages with the key "${cut(key)}": one key with dots in it, and one in nested groups`);
    seen.add(key);
    if (!isBlank(value)) messages.push({ key, source: value });
  }
  return messages;
}

function readDocument(format: DocumentFormat, content: unknown, fields: string[]): ReadContent {
  if (format === "json" && (typeof content !== "object" || content === null)) {
    return invalid("content must be an object or a list when the format is json, not JSON written as text");
  }
  // Core's Markdown reader skips a byte order mark but not in its offsets, so translations would land one character off.
  const text = format === "json" ? "" : requireText(content, format).replace(/^\uFEFF/, "");
  const adapter = ADAPTERS[format];
  const sourcePath = `content.${format}`;
  let parsed: unknown;
  let segments: Segment[];
  try {
    parsed = format === "json" ? content : adapter.parse(text, sourcePath);
    if (hasFrontMatter(format)) {
      const keys = fields.map((field) => String(parsePath(field).segments[0]));
      checkFrontMatter(parsed, keys);
      segments = adapter.extractSegments(parsed, text, { sourcePath, translatableKeys: { "**": keys } });
    } else {
      // Only YAML can repeat a value. Reading a field walks every repeat, so a tiny request could run for ever.
      if (format === "yaml") refuseEndlessAliases(parsed);
      segments = selectedTexts(parsed, fields);
    }
  } catch (error) {
    if (error instanceof TranslationRequestError) throw error;
    // Even a bug of ours becomes INVALID_CONTENT: passing an unknown error on could put content in the server log.
    return invalid(unreadable(format, error));
  }
  return { format, adapter, parsed, text, sourcePath, segments: requireSomething(segments.filter((s) => !isBlank(s.text))) };
}

/** Core reads a text or a list of texts from a front matter field, and skips anything nested without a word. */
function checkFrontMatter(root: unknown, keys: string[]): void {
  if (keys.length === 0) return;
  const node = (root as { children: { type: string; value?: string }[] }).children.find((child) => child.type === "yaml");
  const data: unknown = yamlAdapter.parse(node?.value ?? "");
  if (!isObject(data)) return;
  for (const key of keys) {
    const value = Object.hasOwn(data, key) ? data[key] : undefined;
    if ((Array.isArray(value) ? value : [value]).some((item) => typeof item === "object" && item !== null))
      refuseField(`The front matter field ${cut(key)} holds nested values, and only a text or a list of texts can be translated`);
  }
}

/** Parsers quote the text around a problem, so only its line is passed on. */
function unreadable(format: DocumentFormat, error: unknown): string {
  const name = FORMAT_NAMES[format];
  // The YAML reader's error for an alias that is undefined, or that would expand without end.
  if (error instanceof ReferenceError)
    return `content can't be read as ${name}: an alias has no anchor before it, or is used too many times`;
  const { line, linePos } = error as { line?: unknown; linePos?: { line: number }[] };
  // Front matter has its own line count, which starts below the document's first line.
  const at = typeof line === "number" ? line : linePos?.[0] && linePos[0].line + (hasFrontMatter(format) ? 1 : 0);
  return `content can't be read as ${name}${at === undefined ? "" : ` (line ${at})`}. Check that it is valid and not nested too deeply`;
}

// shortcut: a fixed number, until the limits for a whole request make it a setting.
const MAX_YAML_VALUES = 100_000;

/** Refuses YAML that contains itself or grows too large with its aliases expanded. Visits each value once. */
function refuseEndlessAliases(data: unknown): void {
  // How many values each list or object holds, itself included; 0 while its children are being counted.
  const sizes = new Map<unknown, number>();
  const pending = [data];
  while (pending.length > 0) {
    const node = pending.at(-1);
    if (typeof node !== "object" || node === null || sizes.get(node)) {
      pending.pop();
      continue;
    }
    const children: unknown[] = Object.values(node);
    if (!sizes.has(node)) {
      sizes.set(node, 0);
      for (const child of children) {
        if (sizes.get(child) === 0) invalid("content has a YAML alias inside the value it stands for");
        if (typeof child === "object" && child !== null) pending.push(child);
      }
      continue;
    }
    let size = 1;
    for (const child of children) {
      size += sizes.get(child) ?? 1;
      if (size > MAX_YAML_VALUES)
        invalid(
          `content has more than ${MAX_YAML_VALUES} values with its YAML aliases expanded: the aliases repeat too much, or there is too much content`,
        );
    }
    sizes.set(node, size);
  }
}

function selectedTexts(data: unknown, fields: string[]): Segment[] {
  const found = new Map<string, Segment>();
  for (const id of new Set(fields.flatMap((field) => concretePaths(field, data)))) {
    const { segments } = parsePath(id);
    const text = readAtPath(data, segments);
    // `list.0` and `list[0]` are one text.
    const place = JSON.stringify(segments.map(String));
    if (typeof text === "string" && !found.has(place)) found.set(place, { id, text });
  }
  return [...found.values()];
}

/**
 * The path of each field `field` selects. Core spells them without quotes unless the rule has quotes or `**`, so
 * `products.*.name` would read a key like "a.b" as two keys. This asks for the same fields in a form Core quotes.
 */
function concretePaths(field: string, data: unknown): string[] {
  const { segments } = parsePath(field);
  let paths: string[];
  if (segments.length === 0 || segments.at(-1) === "**" || field.includes('["')) {
    paths = expandPath(field, data);
  } else if (segments.some((segment) => typeof segment === "string" && segment !== "*")) {
    const parts = segments.map((s) => (s === "*" ? "[*]" : typeof s === "number" ? `[${s}]` : `[${JSON.stringify(s)}]`));
    paths = expandPath(parts.join(""), data);
  } else {
    // Without a name there is nothing to quote, so pick from every text by position.
    paths = expandPath("**", data).filter((path) => {
      const parts = parsePath(path).segments;
      return parts.length === segments.length && segments.every((s, i) => s === "*" || s === parts[i]);
    });
  }
  refuseUnplanned(field, segments, data);
  return paths;
}

const QUOTED_KEY = /\["(?:[^"\\]|\\.)*"\]/g;

/**
 * Refuses a selection the plan would leave out: a path to a list or an object, or a text Core can't address.
 */
function refuseUnplanned(field: string, segments: (string | number)[], data: unknown): void {
  // `parsePath` reads the key ["*"] like the wildcard, so look for wildcards with every quoted key replaced.
  const wildcards = parsePath(field.replace(QUOTED_KEY, '["key"]')).segments.map((s) => (s === "*" || s === "**" ? s : null));
  const pending: { node: unknown; depth: number; path: string; reserved: string | null }[] = [
    { node: data, depth: 0, path: "", reserved: null },
  ];
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    const { node, depth, path, reserved } = next;
    const atEnd = depth === segments.length;
    const wildcard = wildcards[depth];
    if (typeof node === "string" && (atEnd || wildcard === "**") && reserved !== null && !isBlank(node)) {
      invalid(
        `content has text to translate under "${cut(reserved)}", and keys named ${RESERVED_KEYS.join(", ")} can't be translated. Rename the key, or choose fields that leave it out`,
      );
    }
    if (typeof node !== "object" || node === null) continue;
    if (atEnd) {
      // A last `*` means the texts at that level. A TOML date is an object too, but holds no text.
      if (wildcards.at(-1) === "*" || node instanceof Date) continue;
      const all = segments.length === 0 ? "**" : `${cut(field)}.**`;
      refuseField(`The field ${cut(field)} is a list or an object in this content. Use ${all} to translate every text in it`);
    }
    if (node instanceof Map) invalid(`content has a YAML !!omap at "${cut(path)}", which can't be translated. Use a plain mapping`);
    const segment = segments[depth];
    for (const [key, value] of Object.entries(node)) {
      const matches = typeof segment === "number" ? Array.isArray(node) && String(segment) === key : segment === key;
      if (!wildcard && !matches) continue;
      const below = path === "" ? key : `${path}.${key}`;
      pending.push({
        node: value,
        depth: wildcard === "**" ? depth : depth + 1,
        path: below,
        reserved: reserved ?? (RESERVED_KEYS.includes(key) ? below : null),
      });
    }
  }
}
