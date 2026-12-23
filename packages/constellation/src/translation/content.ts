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
      /** The content as sent; empty for JSON, which arrives parsed and whose adapter never reads it. */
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
  const text = format === "json" ? "" : requireText(content, format);
  const adapter = ADAPTERS[format];
  const sourcePath = `content.${format}`;
  let parsed: unknown;
  let segments: Segment[];
  try {
    parsed = format === "json" ? content : adapter.parse(text, sourcePath);
    segments = hasFrontMatter(format)
      ? adapter.extractSegments(parsed, text, { sourcePath, translatableKeys: { "**": fields.map(frontMatterKey) } })
      : selectedTexts(parsed, fields);
  } catch (error) {
    if (error instanceof TranslationRequestError) throw error;
    // Even a bug of ours becomes INVALID_CONTENT: passing an unknown error on could put content in the server log.
    return invalid(unreadable(format, error));
  }
  return { format, adapter, parsed, text, sourcePath, segments: requireSomething(segments.filter((s) => !isBlank(s.text))) };
}

const frontMatterKey = (field: string): string => String(parsePath(field).segments[0]);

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

function selectedTexts(data: unknown, fields: string[]): Segment[] {
  const ids = new Set(fields.flatMap((field) => concretePaths(field, data)));
  return [...ids].flatMap((id) => {
    const text = readAtPath(data, parsePath(id).segments);
    return typeof text === "string" ? [{ id, text }] : [];
  });
}

/**
 * The path of each field `field` selects. Core spells them without quotes unless the rule has quotes or `**`, so
 * `products.*.name` would read a key like "a.b" as two keys. This asks for the same fields in a form Core quotes.
 */
function concretePaths(field: string, data: unknown): string[] {
  const { segments, hasWildcard } = parsePath(field);
  const quoted = segments.length === 0 || segments.at(-1) === "**" || field.includes('["');
  const paths = quoted
    ? expandPath(field, data)
    : segments.every((segment) => segment === "*")
      ? expandPath("**", data).filter((path) => parsePath(path).segments.length === segments.length)
      : expandPath(segments.map((s) => (s === "*" ? "[*]" : `[${JSON.stringify(s)}]`)).join(""), data);
  if (!hasWildcard) {
    const value = readAtPath(data, segments);
    // A TOML date is an object too, but holds no text.
    if (typeof value === "object" && value !== null && !(value instanceof Date)) {
      const all = segments.length === 0 ? "**" : `${cut(field)}.**`;
      throw new TranslationRequestError(
        "INVALID_FIELDS",
        `The field ${cut(field)} is a list or an object in this content. Use ${all} to translate every text in it`,
      );
    }
    return paths;
  }
  const reserved = reservedKeyOverText(segments, data);
  if (reserved !== null) {
    invalid(
      `content has text to translate under "${cut(reserved)}", and keys named ${RESERVED_KEYS.join(", ")} can't be translated. Rename the key, or choose fields that leave it out`,
    );
  }
  return paths;
}

/**
 * The first reserved key above a text the wildcard path selects. Core leaves those out, and the caller must hear about it.
 * Runs after Core walked the same fields, so content that loops back on itself never gets here.
 */
// shortcut: a quoted key named "*" counts as a wildcard here, so it can refuse too much; needs Core to tell them apart.
function reservedKeyOverText(segments: (string | number)[], data: unknown): string | null {
  const pending: { node: unknown; depth: number; path: string; reserved: string | null }[] = [
    { node: data, depth: 0, path: "", reserved: null },
  ];
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    const { node, depth, path, reserved } = next;
    const segment = segments[depth];
    if (typeof node === "string" && (segment === undefined || segment === "**") && reserved !== null && !isBlank(node)) return reserved;
    if (segment === undefined || typeof node !== "object" || node === null) continue;
    for (const [key, value] of Object.entries(node)) {
      if (segment !== "**" && segment !== "*" && String(segment) !== key) continue;
      const below = path === "" ? key : `${path}.${key}`;
      pending.push({
        node: value,
        depth: segment === "**" ? depth : depth + 1,
        path: below,
        reserved: reserved ?? (RESERVED_KEYS.includes(key) ? below : null),
      });
    }
  }
  return null;
}
