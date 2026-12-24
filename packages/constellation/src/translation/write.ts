import {
  type FileAdapter,
  collectMarkdownSegments,
  markdownAdapter,
  restoreInlineMdxPlaceholders,
} from "@cloudflare/polystella-core/adapters";
import type { SourceText } from "./content.js";

/**
 * The content with `translations`, by text id. A text without one keeps its original, or is left out of a catalog.
 * Undefined when a translation changed something around it.
 */
export type WriteTranslations = (translations: ReadonlyMap<string, string>) => unknown;

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

/** Keeps a catalog's groups and order, with only the messages that were translated and the blank ones. */
export function catalogWriter(catalog: Record<string, unknown>): WriteTranslations {
  return (translations) => {
    const write = (group: Record<string, unknown>, prefix: string): Record<string, unknown> =>
      Object.fromEntries(
        Object.entries(group).flatMap(([key, value]): [string, unknown][] => {
          if (isObject(value)) {
            const messages = write(value, `${prefix}${key}.`);
            return Object.keys(messages).length === 0 ? [] : [[key, messages]];
          }
          const message = translations.get(prefix + key) ?? (typeof value === "string" && value.trim() === "" ? value : undefined);
          return message === undefined ? [] : [[key, message]];
        }),
      );
    return write(catalog, "");
  };
}

const originalsOf = (texts: SourceText[]): Map<string, string> => new Map(texts.map(({ id, text }) => [id, text]));

/**
 * Writes JSON, YAML or TOML, then proves that only the texts changed: read again, it holds the translations, and with
 * the originals put back it is what the content is without any translation.
 */
export function dataWriter(
  adapter: FileAdapter,
  parsed: unknown,
  { texts, select, isJson }: { texts: SourceText[]; select: (data: unknown) => SourceText[]; isJson: boolean },
): WriteTranslations {
  const originals = originalsOf(texts);
  const write = (data: unknown, values: ReadonlyMap<string, string>): string => adapter.applyTranslations(data, "", values);
  const untranslated = write(parsed, originals);
  return (translations) => {
    const written = write(parsed, translations);
    const again = adapter.parse(written);
    const found = select(again);
    const intact =
      found.length === texts.length &&
      found.every(({ id, text }, i) => id === texts[i]?.id && text === (translations.get(id) ?? texts[i].text)) &&
      write(again, originals) === untranslated;
    if (!intact) return undefined;
    return isJson ? again : written;
  };
}

/**
 * Writes Markdown or MDX, then proves that only the texts changed: read again, it has the same texts in the same places,
 * and with the originals put back it is the content that was sent.
 */
export function markdownWriter(
  source: string,
  {
    parsed: sourceTree,
    sourcePath,
    keys,
    texts,
  }: { parsed: ReturnType<typeof markdownAdapter.parse>; sourcePath: string; keys: string[]; texts: SourceText[] },
): WriteTranslations {
  const read = (text: string, parsed = markdownAdapter.parse(text, sourcePath)) => {
    return {
      entries: collectMarkdownSegments(parsed, { sourcePath, frontmatter: { "**": keys } }, text),
      /** Where the front matter ends; 0 without any. */
      frontEnd: parsed.children.find((child) => child.type === "yaml")?.position?.end.offset ?? 0,
      write: (translations: ReadonlyMap<string, string>) => markdownAdapter.applyTranslations(parsed, text, translations, { sourcePath }),
    };
  };
  const frontOriginals = originalsOf(texts.filter(({ id }) => id.startsWith("fm:")));
  /** The front matter with the originals put back, in the form Core writes it. */
  const originalFront = (text: string, end: number): string => read(text.slice(0, end)).write(frontOriginals);
  const original = read(source, sourceTree);
  const front = originalFront(source, original.frontEnd);

  return (translations) => {
    const written = original.write(translations);
    // Nothing was translated, as when this is tried before the first call, so a second reading would prove nothing.
    if (written === source && texts.every(({ id, text }) => (translations.get(id) ?? text) === text)) return written;
    const again = read(written);
    if (again.entries.length !== original.entries.length) return undefined;
    let restored = "";
    let from = again.frontEnd;
    for (const [i, { segment, span }] of again.entries.entries()) {
      const before = original.entries[i];
      if (before === undefined || before.segment.id !== segment.id) return undefined;
      const translation = translations.get(segment.id);
      if (span === undefined || before.span === undefined) {
        // The text of a YAML alias isn't in `texts`: it changes with the one it shares.
        if (frontOriginals.has(segment.id) && segment.text !== (translation ?? before.segment.text)) return undefined;
        continue;
      }
      const wording = source.slice(before.span.start, before.span.end);
      // Components are numbered by their place in the sentence, so they are compared written out.
      const expected =
        translation === undefined || before.placeholders === undefined
          ? (translation ?? wording)
          : restoreInlineMdxPlaceholders(translation, before.placeholders);
      if (written.slice(span.start, span.end) !== expected) return undefined;
      restored += written.slice(from, span.start) + wording;
      from = span.end;
    }
    const intact = restored + written.slice(from) === source.slice(original.frontEnd) && originalFront(written, again.frontEnd) === front;
    return intact ? written : undefined;
  };
}
