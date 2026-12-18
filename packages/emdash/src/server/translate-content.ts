import {
  translateSegments,
  type Glossary,
  type GlossaryInflectionRules,
  type Logger,
  type Segment,
  type TranslateBatchAttemptEvent,
  type Translator,
} from "@cloudflare/polystella-core";
import { splitMarkdownText, type SplitMarkdownText } from "@cloudflare/polystella-core/adapters";
import { validateTokenPreservation } from "@cloudflare/polystella-core/catalog/translate";

import { MAX_CONTENT_FIELDS, type ContentBlockSummary } from "../contracts.js";
import type { BlockFieldPath } from "./options.js";

// One request translates one part; larger entries take several requests.
const MAX_PART_SEGMENTS = 500;
const MAX_PART_CHARACTERS = 30_000;
const MAX_SEGMENTS = 5_000;
const MAX_SEGMENT_CHARACTERS = 20_000;
// The queue keeps earlier parts in one storage row, so this also bounds that row (about 1.5 MB in CJK).
const MAX_TOTAL_CHARACTERS = 500_000;
// One entry is one request here, so nothing else multiplies these provider calls.
const BATCH_CONCURRENCY = 3;

type PathPart = string | number;

interface SegmentLocation {
  field: string;
  /** Where the text lives inside the values, starting at the field name. */
  path: PathPart[];
  leadingWhitespace: string;
  trailingWhitespace: string;
}

/** A span list (text block children or a table cell) whose joined text must keep the source placeholder tokens. */
interface SpanList {
  field: string;
  path: PathPart[];
  segmentIds: string[];
}

/** A Markdown string split into paragraph and list-item segments, rebuilt by core's `splitMarkdownText`. */
interface MarkdownText {
  field: string;
  path: PathPart[];
  split: SplitMarkdownText;
  /** Our segment id → the splitter's own id (`body:0`, ...). */
  adapterIds: Map<string, string>;
}

interface Collector {
  segments: Segment[];
  group: Segment[];
  locations: Map<string, SegmentLocation>;
  spanLists: SpanList[];
  markdownTexts: MarkdownText[];
  blockFields: BlockFieldPaths;
  unlistedBlockTypes: Set<string>;
}

/** Custom Portable Text block type → text paths inside it, like `cards[].title`. */
export type BlockFieldPaths = Readonly<Record<string, readonly BlockFieldPath[]>>;

/**
 * Text in the block types EmDash itself writes: its editor, WordPress import and `emdash/ui` components.
 * Re-check against EmDash's converters and components whenever the tested EmDash version changes.
 */
export const EMDASH_BLOCK_FIELDS: BlockFieldPaths = {
  image: ["alt", "caption", "title"],
  gallery: ["images[].alt", "images[].caption"],
  video: ["caption"],
  button: ["text"],
  buttons: ["buttons[].text"],
  columns: ["columns[].content"],
  cover: ["content"],
  pullquote: ["text", "citation"],
  embed: ["caption"],
  iframe: ["title"],
};

// EmDash block types that hold no prose to translate, so copying them is expected.
const EMDASH_UNTRANSLATED_BLOCK_TYPES = new Set(["break", "code", "file", "htmlBlock", "reference"]);
const MAX_NOTICE_BLOCK_TYPES = 5;
const MAX_NOTICE_LINKS = 5;

/** Custom block types with no `blockFields` entry are copied from the source, so a translation can look incomplete. */
export function unlistedBlocksNotice(plan: Pick<ContentPlan, "unlistedBlockTypes">): string | null {
  const types = plan.unlistedBlockTypes;
  if (types.length === 0) return null;
  const shown = types
    .slice(0, MAX_NOTICE_BLOCK_TYPES)
    .map((type) => `"${type}"`)
    .join(", ");
  const more = types.length > MAX_NOTICE_BLOCK_TYPES ? ` and ${types.length - MAX_NOTICE_BLOCK_TYPES} more` : "";
  return `Blocks of type ${shown}${more} were copied untranslated because blockFields has no entry for them. If they hold text, add them to blockFields.`;
}

/**
 * Sites build heading ids themselves (EmDash adds none), often from the heading text, so a translated
 * heading can get a new id that copied `#…` links no longer match. PolyStella can't know the site's rule.
 */
export function samePageLinksNotice(values: unknown): string | null {
  const hrefs: string[] = [];
  const visit = (value: unknown): void => {
    if (typeof value === "string") for (const [, href = ""] of value.matchAll(/\]\((#[^)\s]+)\)/g)) hrefs.push(href);
    else if (Array.isArray(value)) value.forEach(visit);
    else if (isRecord(value)) {
      if (typeof value.href === "string" && value.href.length > 1 && value.href.startsWith("#")) hrefs.push(value.href);
      Object.values(value).forEach(visit);
    }
  };
  visit(values);
  if (hrefs.length === 0) return null;
  const unique = [...new Set(hrefs)];
  const shown = unique.slice(0, MAX_NOTICE_LINKS).join(", ");
  const more = unique.length > MAX_NOTICE_LINKS ? ` and ${unique.length - MAX_NOTICE_LINKS} more` : "";
  const links = hrefs.length === 1 ? "1 same-page link" : `${hrefs.length} same-page links`;
  return `Review ${links} (${shown}${more}) by hand: if a link points at a heading, the translated heading may have a different anchor.`;
}

export class ContentTranslationInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ContentTranslationInputError";
  }
}

/** The selected text is over one entry's segment or character limit. */
export class ContentTooLargeError extends ContentTranslationInputError {
  constructor(message: string) {
    super(message);
    this.name = "ContentTooLargeError";
  }
}

export interface ContentPlanOptions {
  values: Record<string, unknown>;
  blockFields?: BlockFieldPaths | undefined;
  /** Fields of EmDash's `blocks` type. Their block types are the site's own, so only `blockFields` applies to them. */
  blocksFieldSlugs?: readonly string[] | undefined;
  /** Repeater field slug → subfields to translate: text values, or an image's alt and caption. Other subfields stay as they are. */
  repeaterSubFields?: Readonly<Record<string, readonly string[]>> | undefined;
  /** Block-list field slug → `_key`s of its top-level blocks to translate. The field's other blocks are left as they are. */
  blockKeys?: Readonly<Record<string, readonly string[]>> | undefined;
}

const MAX_BLOCK_PREVIEW_CHARACTERS = 80;

/** Image values keep their media metadata; only these text properties are translated. */
const IMAGE_TEXT_PROPERTIES = ["alt", "caption"] as const;

interface ContentTranslateOptions {
  translator: Translator;
  glossary: Glossary;
  matchInflections?: boolean | undefined;
  inflectionRules?: GlossaryInflectionRules | undefined;
  sourceLocale: string;
  targetLocale: string;
  promptInstruction?: string | undefined;
  onBatchAttempt?: ((event: TranslateBatchAttemptEvent) => void) | undefined;
  onValidationIssue?: ((segmentIds: string[], message: string) => void) | undefined;
  /** Receives glossary warnings on translations that were kept, among other notes. */
  logger?: Logger | undefined;
  signal?: AbortSignal | undefined;
}

type TranslateContentFieldsOptions = ContentPlanOptions & ContentTranslateOptions;

interface TranslateContentFieldsResult {
  patch: Record<string, unknown>;
  batchCount: number;
}

/** An entry's text, cut into parts that each fit one request. */
export interface ContentPlan {
  values: Record<string, unknown>;
  segments: Segment[];
  /** Each part is a list of segment groups, translated by one request. */
  parts: Segment[][][];
  characters: number;
  /** Changes when any source text changes, so parts translated earlier can be matched to the same source. */
  fingerprint: string;
  locations: Map<string, SegmentLocation>;
  spanLists: SpanList[];
  markdownTexts: MarkdownText[];
  /** Custom block types copied as they are because `blockFields` doesn't list them. */
  unlistedBlockTypes: string[];
}

/** Translates every part in one go; routes translate one part per request instead. */
export async function translateContentFields(options: TranslateContentFieldsOptions): Promise<TranslateContentFieldsResult> {
  const plan = await planContentTranslation(options);
  const translations = new Map<string, string>();
  let batchCount = 0;
  for (const [index] of plan.parts.entries()) {
    const part = await translateContentPart(plan, index, options);
    for (const [id, text] of part.translations) translations.set(id, text);
    batchCount += part.batchCount;
  }
  return { patch: applyContentTranslations(plan, translations, options.onValidationIssue), batchCount };
}

export async function planContentTranslation(options: ContentPlanOptions): Promise<ContentPlan> {
  const segments: Segment[] = [];
  const groups: Segment[][] = [];
  const locations = new Map<string, SegmentLocation>();
  const spanLists: SpanList[] = [];
  const markdownTexts: MarkdownText[] = [];
  const unlistedBlockTypes = new Set<string>();
  const fields = Object.entries(options.values);
  if (fields.length > MAX_CONTENT_FIELDS) {
    throw new ContentTranslationInputError(`cannot translate more than ${MAX_CONTENT_FIELDS} fields at once`);
  }
  const blockKeys = options.blockKeys ?? {};
  for (const field of Object.keys(blockKeys)) {
    const value = Object.hasOwn(options.values, field) ? options.values[field] : undefined;
    if (!Array.isArray(value) || Object.hasOwn(options.repeaterSubFields ?? {}, field)) {
      throw new ContentTranslationInputError(`field "${field}" has no blocks to pick`);
    }
  }

  for (const [fieldIndex, [field, value]] of fields.entries()) {
    const collector: Collector = {
      segments,
      group: [],
      locations,
      spanLists,
      markdownTexts,
      blockFields: { ...EMDASH_BLOCK_FIELDS, ...options.blockFields },
      unlistedBlockTypes,
    };
    const subFields =
      options.repeaterSubFields !== undefined && Object.hasOwn(options.repeaterSubFields, field)
        ? options.repeaterSubFields[field]
        : undefined;
    if (subFields !== undefined) {
      // An emptied optional repeater may be saved as null; it has nothing to translate.
      if (value === null) continue;
      collectRepeaterField(value, `field:${fieldIndex}`, field, subFields, collector);
    } else if (typeof value === "string") {
      addSegment(`field:${fieldIndex}`, value, field, [field], collector);
    } else if (Array.isArray(value)) {
      const picked = Object.hasOwn(blockKeys, field) ? pickedBlocks(value, field, blockKeys[field] ?? []) : undefined;
      collectBlockList(value, `field:${fieldIndex}`, field, options, collector, picked);
    } else {
      throw new ContentTranslationInputError(`field "${field}" is not supported for translation`);
    }
    if (collector.group.length > 0) groups.push(collector.group);
  }

  if (segments.length > MAX_SEGMENTS) {
    throw new ContentTooLargeError(`cannot translate more than ${MAX_SEGMENTS} text segments in one entry`);
  }
  const characters = segments.reduce((total, segment) => total + segment.text.length, 0);
  if (characters > MAX_TOTAL_CHARACTERS) {
    throw new ContentTooLargeError(`cannot translate more than ${MAX_TOTAL_CHARACTERS} characters in one entry`);
  }
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(JSON.stringify(segments.map(({ id, text }) => [id, text]))),
  );
  const fingerprint = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
  return {
    values: options.values,
    segments,
    parts: splitIntoParts(groups),
    characters,
    fingerprint,
    locations,
    spanLists,
    markdownTexts,
    unlistedBlockTypes: [...unlistedBlockTypes].sort(),
  };
}

export async function translateContentPart(
  plan: ContentPlan,
  partIndex: number,
  options: ContentTranslateOptions,
): Promise<{ translations: Map<string, string>; batchCount: number }> {
  const groups = plan.parts[partIndex];
  if (groups === undefined) throw new ContentTranslationInputError(`part ${partIndex} does not exist`);
  const result = await translateSegments({
    translator: options.translator,
    segments: groups.flat(),
    groups,
    glossary: options.glossary,
    matchInflections: options.matchInflections,
    inflectionRules: options.inflectionRules,
    sourceLocale: options.sourceLocale,
    targetLocale: options.targetLocale,
    concurrency: BATCH_CONCURRENCY,
    // One call for a retry or a corrective resend, as before the budget was shared.
    maxRetries: 1,
    ...(options.promptInstruction === undefined ? {} : { promptInstruction: options.promptInstruction }),
    ...(options.onBatchAttempt === undefined ? {} : { onBatchAttempt: options.onBatchAttempt }),
    ...(options.logger === undefined ? {} : { logger: options.logger }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });
  for (const [id, outcome] of result.outcomes ?? []) {
    if (outcome.status !== "translated" || outcome.warnings === undefined) continue;
    notifyValidationIssue(
      options.onValidationIssue,
      [id],
      `[polystella-emdash] translation kept with glossary warnings: ${outcome.warnings.join("; ")}`,
    );
  }
  return result;
}

/** Builds the patch from every part's translations and checks placeholder tokens survived. */
export function applyContentTranslations(
  plan: ContentPlan,
  translations: ReadonlyMap<string, string>,
  onValidationIssue?: ContentTranslateOptions["onValidationIssue"],
): Record<string, unknown> {
  const { segments, locations, spanLists, markdownTexts } = plan;
  const patch = structuredClone(plan.values);
  const markdownSegmentFields = new Map(markdownTexts.flatMap((text) => [...text.adapterIds.keys()].map((id) => [id, text.field])));
  for (const segment of segments) {
    const translation = translations.get(segment.id);
    const markdownField = markdownSegmentFields.get(segment.id);
    if (markdownField !== undefined && translation !== undefined) {
      if (validateTokenPreservation(markdownField, segment.text, translation) !== null) {
        const message = `[polystella-emdash] translation changed placeholder tokens in field "${markdownField}"`;
        notifyValidationIssue(onValidationIssue, [segment.id], message);
        throw new Error(message);
      }
      continue;
    }
    const location = locations.get(segment.id);
    if (translation === undefined || location === undefined) {
      const message = `[polystella-emdash] missing translation for internal segment "${segment.id}"`;
      notifyValidationIssue(onValidationIssue, [segment.id], message);
      throw new Error(message);
    }
    const tokenIssue = validateTokenPreservation(location.field, segment.text, translation);
    if (tokenIssue !== null) {
      const message = `[polystella-emdash] translation changed placeholder tokens in field "${location.field}"`;
      notifyValidationIssue(onValidationIssue, [segment.id], message);
      throw new Error(message);
    }
    setAtPath(patch, location, `${location.leadingWhitespace}${translation}${location.trailingWhitespace}`);
  }
  for (const text of markdownTexts) {
    const adapterTranslations = new Map<string, string>();
    for (const [id, adapterId] of text.adapterIds) {
      const translation = translations.get(id);
      if (translation === undefined) throw new Error(`[polystella-emdash] missing translation for internal segment "${id}"`);
      adapterTranslations.set(adapterId, translation);
    }
    const location = { field: text.field, path: text.path, leadingWhitespace: "", trailingWhitespace: "" };
    setAtPath(patch, location, text.split.apply(adapterTranslations));
  }
  validateSpanListTokens(plan.values, patch, spanLists, (segmentIds, message) =>
    notifyValidationIssue(onValidationIssue, segmentIds, message),
  );
  return patch;
}

/** Fills parts in order up to the per-request limits; a group too big for one part continues in the next. */
function splitIntoParts(groups: readonly Segment[][]): Segment[][][] {
  const parts: Segment[][][] = [];
  let part: Segment[][] = [];
  let piece: Segment[] = [];
  let characters = 0;
  let count = 0;
  for (const group of groups) {
    for (const segment of group) {
      if (count > 0 && (characters + segment.text.length > MAX_PART_CHARACTERS || count >= MAX_PART_SEGMENTS)) {
        if (piece.length > 0) part.push(piece);
        parts.push(part);
        part = [];
        piece = [];
        characters = 0;
        count = 0;
      }
      piece.push(segment);
      characters += segment.text.length;
      count += 1;
    }
    if (piece.length > 0) part.push(piece);
    piece = [];
  }
  if (part.length > 0) parts.push(part);
  return parts;
}

/** Each block-list field's top-level blocks, whichever `blockKeys` picks. `target` is the target entry's data, or `null` on a source entry. */
export function contentBlocks(options: ContentPlanOptions, target: Record<string, unknown> | null): Record<string, ContentBlockSummary[]> {
  const blockFields = { ...EMDASH_BLOCK_FIELDS, ...options.blockFields };
  return Object.fromEntries(
    Object.entries(options.values).flatMap(([field, value]) => {
      if (!Array.isArray(value) || Object.hasOwn(options.repeaterSubFields ?? {}, field)) return [];
      const targetBlocks = target !== null && Object.hasOwn(target, field) ? target[field] : undefined;
      const targetKeys = new Set(
        Array.isArray(targetBlocks) ? targetBlocks.flatMap((block) => (isPortableTextNode(block) ? [block._key] : [])) : [],
      );
      const summaries = value.filter(isPortableTextNode).map((block): ContentBlockSummary => {
        const collector: Collector = {
          segments: [],
          group: [],
          locations: new Map(),
          spanLists: [],
          markdownTexts: [],
          blockFields,
          unlistedBlockTypes: new Set(),
        };
        collectBlockList([block], "block", field, options, collector);
        // Spans are trimmed segments, so a link or bold span would otherwise leave a space before the punctuation after it.
        const text = collector.segments
          .map((segment) => segment.text)
          .join(" ")
          .replace(/\s+/g, " ")
          .replace(/ ([,.;:!?)\]])/g, "$1");
        const preview = text.length > MAX_BLOCK_PREVIEW_CHARACTERS ? `${text.slice(0, MAX_BLOCK_PREVIEW_CHARACTERS - 1)}…` : text;
        const style = block._type === "block" && typeof block.style === "string" ? { style: block.style } : {};
        return { key: block._key, type: block._type, ...style, preview, isNew: target !== null && !targetKeys.has(block._key) };
      });
      return [[field, summaries]];
    }),
  );
}

/**
 * Block-list fields where a `_key` both sides share holds a different kind of block, such as a heading in one and a
 * paragraph in the other. Imported translations often number their keys by position, so the same key can mean another block.
 */
export function misalignedBlockFields(values: Record<string, unknown>, target: Record<string, unknown>): string[] {
  return Object.entries(values).flatMap(([field, value]) => {
    const targetBlocks = Object.hasOwn(target, field) ? target[field] : undefined;
    if (!Array.isArray(value) || !Array.isArray(targetBlocks)) return [];
    const targetKinds = new Map(targetBlocks.filter(isPortableTextNode).map((block) => [block._key, blockKind(block)]));
    const misaligned = value.filter(isPortableTextNode).some((block) => {
      const kind = targetKinds.get(block._key);
      return kind !== undefined && kind !== blockKind(block);
    });
    return misaligned ? [field] : [];
  });
}

function blockKind(block: Record<string, unknown> & { _type: string }): string {
  if (block._type !== "block") return block._type;
  return `block:${typeof block.style === "string" ? block.style : "normal"}`;
}

/** `values` with each picked field cut down to its picked blocks, for warnings about just those. */
export function pickedValues(
  values: Record<string, unknown>,
  blockKeys: Readonly<Record<string, readonly string[]>> | undefined,
): Record<string, unknown> {
  if (blockKeys === undefined) return values;
  return Object.fromEntries(
    Object.entries(values).map(([field, value]) => {
      const keys = Object.hasOwn(blockKeys, field) ? blockKeys[field] : undefined;
      if (keys === undefined || !Array.isArray(value)) return [field, value];
      return [field, value.filter((block) => isPortableTextNode(block) && keys.includes(block._key))];
    }),
  );
}

function collectBlockList(
  blocks: readonly unknown[],
  idPrefix: string,
  field: string,
  options: ContentPlanOptions,
  collector: Collector,
  picked?: ReadonlySet<string> | undefined,
): void {
  if (options.blocksFieldSlugs?.includes(field) === true)
    collectBlocksField(blocks, idPrefix, field, options.blockFields ?? {}, collector, picked);
  else collectBlocks(blocks, idPrefix, field, [field], collector, picked);
}

function pickedBlocks(blocks: readonly unknown[], field: string, keys: readonly string[]): Set<string> {
  const present = new Set(blocks.flatMap((block) => (isPortableTextNode(block) ? [block._key] : [])));
  const missing = keys.find((key) => !present.has(key));
  if (missing !== undefined) {
    throw new ContentTranslationInputError(`block "${missing}" is no longer in field "${field}"; reload and pick the blocks again`);
  }
  return new Set(keys);
}

function collectBlocks(
  blocks: readonly unknown[],
  idPrefix: string,
  field: string,
  path: PathPart[],
  collector: Collector,
  picked?: ReadonlySet<string> | undefined,
): void {
  for (const [blockIndex, block] of blocks.entries()) {
    const blockPath = [...path, blockIndex];
    if (!isPortableTextNode(block)) {
      throw inputError(`Portable Text field "${field}" contains an invalid block`, blockPath);
    }
    if (picked !== undefined && !picked.has(block._key)) continue;
    const blockId = `${idPrefix}:block:${blockIndex}`;
    if (block._type === "block") {
      if (!Array.isArray(block.children)) {
        throw inputError(`Portable Text field "${field}" contains a block without children`, blockPath);
      }
      if (block.style !== "code") collectSpans(block.children, blockId, field, [...blockPath, "children"], collector);
    } else if (block._type === "table") {
      collectTable(block, blockId, field, blockPath, collector);
    } else {
      collectCustomBlock(block, collector.blockFields, blockId, field, blockPath, collector);
    }
  }
}

function collectBlocksField(
  blocks: readonly unknown[],
  idPrefix: string,
  field: string,
  blockFields: BlockFieldPaths,
  collector: Collector,
  picked?: ReadonlySet<string> | undefined,
): void {
  for (const [blockIndex, block] of blocks.entries()) {
    if (!isPortableTextNode(block)) throw inputError(`blocks field "${field}" contains an invalid block`, [field, blockIndex]);
    if (picked !== undefined && !picked.has(block._key)) continue;
    collectCustomBlock(block, blockFields, `${idPrefix}:block:${blockIndex}`, field, [field, blockIndex], collector);
  }
}

function collectCustomBlock(
  block: Record<string, unknown> & { _type: string },
  blockFields: BlockFieldPaths,
  blockId: string,
  field: string,
  blockPath: PathPart[],
  collector: Collector,
): void {
  const fieldPaths = Object.hasOwn(blockFields, block._type) ? blockFields[block._type] : undefined;
  if (fieldPaths === undefined && !EMDASH_UNTRANSLATED_BLOCK_TYPES.has(block._type)) collector.unlistedBlockTypes.add(block._type);
  for (const fieldPath of fieldPaths ?? []) {
    const { path, markdown } =
      typeof fieldPath === "string" ? { path: fieldPath, markdown: false } : { path: fieldPath.path, markdown: true };
    collectBlockPath(block, path.split("."), markdown, blockId, field, blockPath, collector);
  }
}

function collectTable(table: Record<string, unknown>, blockId: string, field: string, blockPath: PathPart[], collector: Collector): void {
  if (!Array.isArray(table.rows)) throw inputError(`Portable Text field "${field}" contains a table without rows`, blockPath);
  for (const [rowIndex, row] of table.rows.entries()) {
    const rowPath = [...blockPath, "rows", rowIndex];
    if (!isRecord(row) || !Array.isArray(row.cells)) {
      throw inputError(`Portable Text field "${field}" contains an invalid table row`, rowPath);
    }
    for (const [cellIndex, cell] of row.cells.entries()) {
      const cellPath = [...rowPath, "cells", cellIndex];
      if (!isRecord(cell) || !Array.isArray(cell.content)) {
        throw inputError(`Portable Text field "${field}" contains an invalid table cell`, cellPath);
      }
      collectSpans(cell.content, `${blockId}:row:${rowIndex}:cell:${cellIndex}`, field, [...cellPath, "content"], collector);
    }
  }
}

function collectSpans(spans: readonly unknown[], idPrefix: string, field: string, path: PathPart[], collector: Collector): void {
  const segmentIds: string[] = [];
  for (const [spanIndex, span] of spans.entries()) {
    if (!isPortableTextSpan(span)) throw inputError(`Portable Text field "${field}" contains an invalid span`, [...path, spanIndex]);
    const id = `${idPrefix}:span:${spanIndex}`;
    if (addSegment(id, span.text, field, [...path, spanIndex, "text"], collector)) segmentIds.push(id);
  }
  if (segmentIds.length > 0) collector.spanLists.push({ field, path, segmentIds });
}

/** Follows one `a.b[].c` path. Strings are translated; a Portable Text array is walked like a field. */
function collectBlockPath(
  node: unknown,
  parts: string[],
  markdown: boolean,
  id: string,
  field: string,
  path: PathPart[],
  collector: Collector,
): void {
  const addText = markdown ? addMarkdownText : addSegment;
  const [head, ...rest] = parts;
  if (head === undefined || !isRecord(node)) return;
  const isList = head.endsWith("[]");
  const key = isList ? head.slice(0, -2) : head;
  if (!Object.hasOwn(node, key)) return;
  const value = node[key];
  const valuePath = [...path, key];
  const valueId = `${id}:${key}`;
  if (isList) {
    if (!Array.isArray(value)) return;
    for (const [index, item] of value.entries()) {
      const itemPath = [...valuePath, index];
      if (rest.length > 0) collectBlockPath(item, rest, markdown, `${valueId}:${index}`, field, itemPath, collector);
      else if (typeof item === "string") addText(`${valueId}:${index}`, item, field, itemPath, collector);
    }
  } else if (rest.length > 0) {
    collectBlockPath(value, rest, markdown, valueId, field, valuePath, collector);
  } else if (typeof value === "string") {
    addText(valueId, value, field, valuePath, collector);
  } else if (Array.isArray(value)) {
    collectBlocks(value, valueId, field, valuePath, collector);
  }
}

function validateSpanListTokens(
  source: Record<string, unknown>,
  patch: Record<string, unknown>,
  spanLists: readonly SpanList[],
  onValidationIssue: (segmentIds: string[], message: string) => void,
): void {
  for (const { field, path, segmentIds } of spanLists) {
    const sourceSpans = getAtPath(source, path);
    const translatedSpans = getAtPath(patch, path);
    if (!Array.isArray(sourceSpans) || !Array.isArray(translatedSpans)) continue;
    if (validateTokenPreservation(field, sourceSpans.map(spanText).join(""), translatedSpans.map(spanText).join("")) !== null) {
      const message = `[polystella-emdash] translation changed placeholder tokens in field "${field}"`;
      onValidationIssue(segmentIds, message);
      throw new Error(message);
    }
  }
}

function notifyValidationIssue(callback: TranslateContentFieldsOptions["onValidationIssue"], segmentIds: string[], message: string): void {
  try {
    callback?.(segmentIds, message);
  } catch {
    // Diagnostics must not change translation behavior.
  }
}

function spanText(value: unknown): string {
  return isRecord(value) && value._type === "span" && typeof value.text === "string" ? value.text : "";
}

function collectRepeaterField(value: unknown, id: string, field: string, subFields: readonly string[], collector: Collector): void {
  if (!Array.isArray(value)) throw new ContentTranslationInputError(`repeater field "${field}" is not a list`);
  for (const [item, row] of value.entries()) {
    if (!isRecord(row)) throw new ContentTranslationInputError(`repeater field "${field}" contains an invalid item`);
    for (const subField of subFields) {
      const subValue = Object.hasOwn(row, subField) ? row[subField] : undefined;
      const subId = `${id}:item:${item}:${subField}`;
      if (typeof subValue === "string") {
        addSegment(subId, subValue, field, [field, item, subField], collector);
      } else if (isRecord(subValue)) {
        for (const property of IMAGE_TEXT_PROPERTIES) {
          const text = subValue[property];
          if (typeof text === "string") addSegment(`${subId}:${property}`, text, field, [field, item, subField, property], collector);
        }
      }
    }
  }
}

/** Returns whether the text produced a segment; blank text is left as-is. */
function addSegment(id: string, source: string, field: string, path: PathPart[], collector: Collector): boolean {
  const text = source.trim();
  if (text.length === 0) return false;
  if (text.length > MAX_SEGMENT_CHARACTERS) {
    throw inputError(`one text segment exceeds ${MAX_SEGMENT_CHARACTERS} characters`, path);
  }
  const start = source.indexOf(text);
  const segment: Segment = { id, text, markup: "html" };
  collector.group.push(segment);
  collector.segments.push(segment);
  collector.locations.set(id, {
    field,
    path,
    leadingWhitespace: source.slice(0, start),
    trailingWhitespace: source.slice(start + text.length),
  });
  return true;
}

/** Splits Markdown into paragraph and list-item segments so the model never sees its block structure. */
function addMarkdownText(id: string, source: string, field: string, path: PathPart[], collector: Collector): boolean {
  if (source.trim().length === 0) return false;
  const split = splitMarkdownText(source);
  const adapterIds = new Map<string, string>();
  for (const segment of split.segments) {
    if (segment.text.length > MAX_SEGMENT_CHARACTERS)
      throw inputError(`one text segment exceeds ${MAX_SEGMENT_CHARACTERS} characters`, path);
    const ownId = `${id}:${segment.id}`;
    adapterIds.set(ownId, segment.id);
    const ownSegment = { ...segment, id: ownId };
    collector.group.push(ownSegment);
    collector.segments.push(ownSegment);
  }
  if (adapterIds.size === 0) return false;
  collector.markdownTexts.push({ field, path, split, adapterIds });
  return true;
}

function getAtPath(root: unknown, path: readonly PathPart[]): unknown {
  let current = root;
  for (const part of path) {
    if (typeof current !== "object" || current === null) return undefined;
    current = (current as Record<PathPart, unknown>)[part];
  }
  return current;
}

function setAtPath(patch: Record<string, unknown>, location: SegmentLocation, translation: string): void {
  const last = location.path.at(-1);
  const parent = getAtPath(patch, location.path.slice(0, -1));
  if (last === undefined || typeof parent !== "object" || parent === null) {
    throw new Error(`[polystella-emdash] field "${location.field}" changed structure at ${formatPath(location.path)}`);
  }
  (parent as Record<PathPart, unknown>)[last] = translation;
}

function inputError(message: string, path: readonly PathPart[]): ContentTranslationInputError {
  return new ContentTranslationInputError(path.length > 1 ? `${message} at ${formatPath(path)}` : message);
}

/** `["body", 3, "cards", 0, "title"]` → `body[3].cards[0].title`. */
function formatPath(path: readonly PathPart[]): string {
  return path.map((part, index) => (typeof part === "number" ? `[${part}]` : index === 0 ? part : `.${part}`)).join("");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPortableTextNode(value: unknown): value is Record<string, unknown> & { _type: string; _key: string } {
  return (
    isRecord(value) && typeof value._type === "string" && value._type.length > 0 && typeof value._key === "string" && value._key.length > 0
  );
}

function isPortableTextSpan(value: unknown): value is Record<string, unknown> & { _type: "span"; _key: string; text: string } {
  return (
    isPortableTextNode(value) &&
    value._type === "span" &&
    typeof value.text === "string" &&
    (value.marks === undefined || (Array.isArray(value.marks) && value.marks.every((mark) => typeof mark === "string")))
  );
}
