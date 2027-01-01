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
import { type TranslationLimits, checkLimit, checkSize } from "./limits.js";
import { checkMarkdown } from "./markdown-size.js";
import { TranslationRequestError, cut } from "./request.js";
import { definitionsIn, withFullReferences } from "./markup.js";
import { joinParagraphs, markersIn, splitParagraphs } from "./text.js";
import { type WriteTranslations, catalogWriter, dataWriter, markdownWriter } from "./write.js";

type DataFormat = "json" | "yaml" | "toml";
type DocumentFormat = DataFormat | "markdown" | "mdx";

/** One text to translate. `id` is what the model sees, and `context` the caller's hint. */
export interface SourceText extends Segment {
  /** What the caller knows it by: a paragraph's number, a catalog key, or a path. */
  name: string;
}

/** Content that was read and found to hold at least one text to translate. */
export interface ReadContent {
  format: ContentFormat;
  /** Only the catalog format uses it. */
  messageSyntax: MessageSyntax;
  /** Every selected text that isn't blank. */
  texts: SourceText[];
  /** `texts` cut into sections that the model should see together. */
  groups?: Segment[][] | undefined;
  /** What the model must know about the format. */
  promptInstruction?: string | undefined;
  /** The labels that links and footnotes in the content can use, as Markdown compares them. */
  definitions: ReadonlySet<string>;
  write: WriteTranslations;
}

// Typed alike, because each one only ever gets what its own `parse` returned.
const DATA_ADAPTERS: Record<DataFormat, FileAdapter> = { json: jsonAdapter, yaml: yamlAdapter, toml: tomlAdapter as FileAdapter };
const FORMAT_NAMES: Record<DocumentFormat, string> = { json: "JSON", yaml: "YAML", toml: "TOML", markdown: "Markdown", mdx: "MDX" };
/** Key names Core's paths can't address. */
const RESERVED_KEYS = ["__proto__", "prototype", "constructor"];

const invalid = (message: string): never => {
  throw new TranslationRequestError("INVALID_CONTENT", message);
};

const refuseField = (message: string): never => {
  throw new TranslationRequestError("INVALID_FIELDS", message);
};

const refuseHint = (key: string, problem: string): never => {
  throw new TranslationRequestError("INVALID_HINTS", `context.hints: "${cut(key)}" ${problem}`);
};

const isBlank = (text: string): boolean => text.trim() === "";
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const at = (path: string): string => (path === "" ? "the top level" : `"${cut(path)}"`);

const requireText = (content: unknown, format: ContentFormat): string =>
  typeof content === "string" ? content : invalid(`content must be a string when the format is ${format}`);

/** On one line, so nothing in a caller's note can look like a line of the prompt's own. */
export const oneLine = (note: string): string => note.replace(/[\s\u0085]+/g, " ").trim();

export interface ReadSettings {
  /** Checked key paths. */
  fields: string[];
  messageSyntax: MessageSyntax;
  /** The caller's notes, by catalog key or path. */
  hints: Record<string, string>;
  limits: TranslationLimits;
  /** How many target locales the request has. */
  locales: number;
}

/** Each format reads only the settings it has. */
export function readContent(format: ContentFormat, content: unknown, settings: ReadSettings): ReadContent {
  const read = readTexts(format, content, settings);
  const texts = read.texts.filter(({ text }) => !isBlank(text));
  if (texts.length === 0) throw new TranslationRequestError("NOTHING_TO_TRANSLATE", "The content has no text to translate");
  checkLimit(settings.limits, "texts", texts.length, "texts to translate", "Split the content");
  // Core numbers the messages of each call itself.
  const ids = format === "catalog" ? texts.map((_, i) => `catalog:${i}`) : texts.map(({ id }) => id);
  refuseOwnMarkers(texts, new Set(ids));
  try {
    // Finds out before anything is paid for whether the content comes back the same, and isn't nested too deeply to be sent.
    const originals = new Map(texts.map(({ id, text }) => [id, text]));
    if (JSON.stringify(read.write(originals)) !== undefined) return { ...read, format, messageSyntax: settings.messageSyntax, texts };
  } catch {
    // The same refusal: an error may quote the content.
  }
  return invalid("content can't be written back as it is after translation. It may be nested too deeply");
}

/** Core would take such a line for the start of another text's translation. */
function refuseOwnMarkers(texts: SourceText[], ids: ReadonlySet<string>): void {
  for (const { name, text } of texts) {
    if (markersIn(text).some((marker) => ids.has(marker)))
      invalid(
        `content has a line in "${cut(name)}" that starts and ends with @@ and has one of this request's own markers in between. Change or remove the line`,
      );
  }
}

type ReadTexts = Pick<ReadContent, "texts" | "groups" | "promptInstruction" | "definitions" | "write">;

const NO_DEFINITIONS: ReadonlySet<string> = new Set();

function readTexts(format: ContentFormat, content: unknown, settings: ReadSettings): ReadTexts {
  if (format === "text") {
    const { paragraphs, gaps } = splitParagraphs(requireText(content, format));
    const texts = paragraphs.map((text, i): SourceText => ({ id: String(i + 1), name: String(i + 1), text }));
    return {
      texts,
      definitions: NO_DEFINITIONS,
      write: (translations) => joinParagraphs({ paragraphs: texts.map(({ id, text }) => translations.get(id) ?? text), gaps }),
    };
  }
  if (format === "catalog") {
    if (!isObject(content)) return invalid("content must be an object of messages when the format is catalog");
    checkData(content, settings.limits);
    return { texts: catalogMessages(content, settings.hints), definitions: NO_DEFINITIONS, write: catalogWriter(content) };
  }
  try {
    return format === "markdown" || format === "mdx" ? readMarkdown(format, content, settings) : readData(format, content, settings);
  } catch (error) {
    if (error instanceof TranslationRequestError) throw error;
    // Even a bug of ours becomes INVALID_CONTENT: passing an unknown error on could put content in the server log.
    return invalid(unreadable(format, error));
  }
}

/** A loop, not recursion, so deep nesting can't overflow the stack. */
function catalogMessages(catalog: Record<string, unknown>, hints: Record<string, string>): SourceText[] {
  const messages = new Map<string, SourceText>();
  const pending = Object.entries(catalog).reverse();
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    const [key, value] = next;
    if (isObject(value)) {
      for (const [child, inner] of Object.entries(value).reverse()) pending.push([`${key}.${child}`, inner]);
      continue;
    }
    if (typeof value !== "string") return invalid(`content: the message "${cut(key)}" must be a string or a group of messages`);
    if (messages.has(key))
      invalid(`content has two messages with the key "${cut(key)}": one key with dots in it, and one in nested groups`);
    messages.set(key, { id: key, name: key, text: value });
  }
  for (const [key, hint] of Object.entries(hints)) {
    const message = messages.get(key) ?? refuseHint(key, "isn't a message of this catalog");
    message.context = oneLine(hint);
  }
  return [...messages.values()];
}

function readData(format: DataFormat, content: unknown, { fields, hints, limits }: ReadSettings): ReadTexts {
  if (format === "json" && (typeof content !== "object" || content === null)) {
    return invalid("content must be an object or a list when the format is json, not JSON written as text");
  }
  const adapter = DATA_ADAPTERS[format];
  const parsed = format === "json" ? content : adapter.parse(requireText(content, format).replace(/^\uFEFF/, ""));
  if (format === "yaml") checkYaml(parsed);
  checkData(parsed, limits);
  const select = (data: unknown): SourceText[] => {
    let all: AnyPath[] | undefined;
    const everyPath = (): AnyPath[] => (all ??= expandPath("**", data).map((path) => ({ path, segments: parsePath(path).segments })));
    const paths = new Set([...new Set(fields)].flatMap((field) => concretePaths(field, data, everyPath)));
    return textsAt(
      data,
      [...paths].map((path) => ({ id: path, name: path })),
    );
  };
  const texts = select(parsed);
  addHints(parsed, texts, hints);
  return { texts, definitions: NO_DEFINITIONS, write: dataWriter(adapter, parsed, { texts, select, isJson: format === "json" }) };
}

function readMarkdown(format: "markdown" | "mdx", content: unknown, { fields, hints, limits, locales }: ReadSettings): ReadTexts {
  const source = requireText(content, format);
  // Core counts positions without a byte order mark.
  const mark = source.startsWith("\uFEFF") ? "\uFEFF" : "";
  const text = source.slice(mark.length);
  checkMarkdown(text, format, locales);
  const sourcePath = `content.${format}`;
  const parsed = markdownAdapter.parse(text, sourcePath);
  const keys = [...new Set(fields.map((field) => String(parsePath(field).segments[0])))];
  const data = keys.length > 0 ? readFrontMatter(parsed.children.find((child) => child.type === "yaml")?.value ?? "", keys, limits) : {};
  const segments = markdownAdapter.extractSegments(parsed, text, { sourcePath, translatableKeys: { "**": keys } });
  const isBody = ({ id }: Segment): boolean => id.startsWith("body:");
  // Only what the model sees: a text that fails keeps the words and links of `text`.
  const full = withFullReferences(text, parsed);
  const sentBody =
    full === text
      ? segments.filter(isBody)
      : markdownAdapter.extractSegments(markdownAdapter.parse(full, sourcePath), full, { sourcePath, translatableKeys: {} });
  const body = sentBody.map((segment): SourceText => ({ ...segment, name: segment.id }));
  // Core lists the same texts in the same order, but its ids don't quote a key such as "a.b", as a path must.
  const names = keys.flatMap((key) => expandPath(`[${JSON.stringify(key)}].**`, data)).filter((path) => textAt(data, path) !== "");
  const ids = segments.filter((segment) => !isBody(segment)).map(({ id }) => id);
  const front = textsAt(
    data,
    ids.flatMap((id, i) => (names[i] === undefined ? [] : [{ id, name: names[i] }])),
  );
  addHints(data, front, hints);
  const texts = [...body, ...front];
  const sent = texts.filter((t) => !isBlank(t.text));
  const write = markdownWriter(text, { parsed, sourcePath, keys, texts });
  return {
    texts,
    groups: markdownAdapter.groupSegments?.(parsed, sent),
    promptInstruction: markdownAdapter.promptInstruction,
    definitions: definitionsIn(parsed),
    write: (translations) => {
      const written = write(translations);
      return written === undefined ? undefined : mark + written;
    },
  };
}

/** Core reads a text or a list of texts from a front matter field, and skips anything nested without a word. */
function readFrontMatter(block: string, keys: string[], limits: TranslationLimits): Record<string, unknown> {
  const data = yamlAdapter.parse(block);
  if (!isObject(data)) return {};
  const values = keys.map((key) => (Object.hasOwn(data, key) ? data[key] : undefined));
  // Core writes the whole block anew once one of its texts is translated.
  if (values.some((value) => typeof value === "string" || Array.isArray(value))) checkYaml(data);
  for (const [i, value] of values.entries()) {
    if ((Array.isArray(value) ? value : [value]).some((item) => typeof item === "object" && item !== null))
      refuseField(`The front matter field ${cut(keys[i] ?? "")} holds nested values, and only a text or a list of texts can be translated`);
  }
  checkData(Object.fromEntries(keys.flatMap((key) => (Object.hasOwn(data, key) ? [[key, data[key]]] : []))), limits);
  return data;
}

/** Parsers quote the text around a problem, so only its line is passed on. */
function unreadable(format: DocumentFormat, error: unknown): string {
  const name = FORMAT_NAMES[format];
  // The YAML reader's error for an alias that is undefined, or that would expand without end.
  if (error instanceof ReferenceError)
    return `content can't be read as ${name}: an alias has no anchor before it, or is used too many times`;
  const { line, linePos } = error as { line?: unknown; linePos?: { line: number }[] };
  // Front matter has its own line count, which starts below the document's first line.
  const lineNumber = typeof line === "number" ? line : linePos?.[0] && linePos[0].line + (hasFrontMatter(format) ? 1 : 0);
  const numbers = format === "toml" ? `. A whole number above ${Number.MAX_SAFE_INTEGER} must be in quotes` : "";
  return `content can't be read as ${name}${lineNumber === undefined ? "" : ` (line ${lineNumber})`}. Check that it is valid and not nested too deeply${numbers}`;
}

/** A key is part of the path of every text below it, so one long key can fill the memory. */
const MAX_PATH_CHARACTERS = 2_000_000;

/** Refuses data that is nested too deeply or holds too much, before each field walks all of it. A loop, for the same reason. */
function checkData(content: unknown, { depth, values }: TranslationLimits): void {
  let count = 1;
  let pathCharacters = 0;
  const pending = [{ node: content, level: 1, path: 0 }];
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    const { node, level, path } = next;
    if (typeof node !== "object" || node === null || node instanceof Date) continue;
    if (level > depth) invalid(`content is nested more than ${depth} levels deep`);
    const children = Object.entries(node);
    count += children.length;
    checkSize(count, values, "values in its lists and objects, with YAML aliases written out");
    for (const [key, child] of children) {
      if (typeof child === "string") pathCharacters += path + key.length;
      else pending.push({ node: child, level: level + 1, path: path + key.length });
    }
    checkSize(pathCharacters, MAX_PATH_CHARACTERS, "characters in its keys, which count again for every text below them");
  }
}

const isInexact = (value: unknown): boolean => Number.isInteger(value) && !Number.isSafeInteger(value);

/** Refuses YAML that contains itself, and values that would come back changed. Visits each value once. */
function checkYaml(data: unknown): void {
  const refuseNumber = (path: string): never =>
    invalid(`content has a whole number at ${at(path)} that is too large to be kept exactly. Put it in quotes`);
  // The lists and objects seen so far; false while their children are being checked.
  const checked = new Map<unknown, boolean>();
  const pending = [{ node: data, path: "" }];
  for (let next = pending.at(-1); next !== undefined; next = pending.at(-1)) {
    const { node, path } = next;
    if (isInexact(node)) refuseNumber(path);
    if (typeof node !== "object" || node === null || checked.get(node)) {
      pending.pop();
      continue;
    }
    if (!Array.isArray(node) && Object.getPrototypeOf(node) !== Object.prototype)
      invalid(
        `content has a YAML value at ${at(path)} that can't be written back: a date in YAML 1.1, !!timestamp, !!binary, !!set or !!omap. Use a quoted text, a list or a mapping`,
      );
    if (checked.has(node)) {
      checked.set(node, true);
      continue;
    }
    checked.set(node, false);
    for (const [key, child] of Object.entries(node) as [string, unknown][]) {
      const below = Array.isArray(node) ? `${path}[${key}]` : path === "" ? key : `${path}.${key}`;
      // A key that was a number reads as the text of that number, already rounded.
      if (!Array.isArray(node) && isInexact(Number(key)) && String(Number(key)) === key) refuseNumber(below);
      if (checked.get(child) === false) invalid("content has a YAML alias inside the value it stands for");
      if (typeof child === "number" || typeof child === "object") pending.push({ node: child, path: below });
    }
  }
}

/** Where a path leads: `list.0` and `list[0]` are one place, and so are two paths to a value that a YAML alias shares. */
function placeOf(data: unknown, path: string): { holder: unknown; key: string } {
  const { segments } = parsePath(path);
  return { holder: segments.length === 0 ? undefined : readAtPath(data, segments.slice(0, -1)), key: String(segments.at(-1)) };
}

const textAt = (data: unknown, path: string): unknown => readAtPath(data, parsePath(path).segments);

/** The texts at `paths`, each place once. */
function textsAt(data: unknown, paths: { id: string; name: string }[]): SourceText[] {
  const texts: SourceText[] = [];
  const seen = new Map<unknown, Set<string>>();
  for (const { id, name } of paths) {
    const text = textAt(data, name);
    if (typeof text !== "string") continue;
    const { holder, key } = placeOf(data, name);
    const keys = seen.get(holder) ?? new Set();
    seen.set(holder, keys);
    if (!keys.has(key)) texts.push({ id, name, text });
    keys.add(key);
  }
  return texts;
}

function addHints(data: unknown, texts: SourceText[], hints: Record<string, string>): void {
  const named = Object.entries(hints);
  if (named.length === 0) return;
  const byHolder = new Map<unknown, Map<string, SourceText>>();
  for (const text of texts) {
    const { holder, key } = placeOf(data, text.name);
    byHolder.set(holder, (byHolder.get(holder) ?? new Map<string, SourceText>()).set(key, text));
  }
  for (const [path, hint] of named) {
    let place: ReturnType<typeof placeOf>;
    try {
      if (parsePath(path).hasWildcard) return refuseHint(path, "has a wildcard, and a hint is about one text");
      place = placeOf(data, path);
    } catch (error) {
      if (error instanceof TranslationRequestError) throw error;
      return refuseHint(path, "isn't a path, such as products[0].name");
    }
    const text = byHolder.get(place.holder)?.get(place.key) ?? refuseHint(path, "isn't one of the texts selected in this content");
    if (text.context !== undefined) refuseHint(path, "is about a text that has another hint already");
    text.context = oneLine(hint);
  }
}

/** One of all the paths in the data. */
interface AnyPath {
  path: string;
  segments: ReturnType<typeof parsePath>["segments"];
}

/**
 * The path of each field `field` selects. Core spells them without quotes unless the rule has quotes or `**`, so
 * `products.*.name` would read a key like "a.b" as two keys. This asks for the same fields in a form Core quotes.
 */
function concretePaths(field: string, data: unknown, everyPath: () => AnyPath[]): string[] {
  const { segments } = parsePath(field);
  let paths: string[];
  if (segments.length === 0 || segments.at(-1) === "**" || field.includes('["')) {
    paths = expandPath(field, data);
  } else if (segments.some((segment) => typeof segment === "string" && segment !== "*")) {
    const parts = segments.map((s) => (s === "*" ? "[*]" : typeof s === "number" ? `[${s}]` : `[${JSON.stringify(s)}]`));
    paths = expandPath(parts.join(""), data);
  } else {
    // Without a name there is nothing to quote, so pick from every text by position.
    paths = everyPath()
      .filter((any) => any.segments.length === segments.length && segments.every((s, i) => s === "*" || s === any.segments[i]))
      .map(({ path }) => path);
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
