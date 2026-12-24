import { requestGlossary, type ApplicableGlossary } from "./applicable-glossary.js";
import { doNotTranslateTerm, entryFlag, preferredTranslationTexts, type Glossary } from "./glossary.js";
import { IncompleteReplyError } from "./incomplete-reply.js";
import { assertUniqueSegmentIds, type Segment } from "./segment.js";

const MARKER = "@@";
const MARKER_LINE_RE = /^@@([^@\n]+?)@@\s*$/gm;
/** The same line behind a list indent or quote mark too, which a model may leave out. */
const MARKER_LIKE_LINE_RE = /^[ \t>]*@@([^@\n]+)@@\s*$/gm;

if (MARKER !== "@@") {
  throw new Error(
    `[polystella] internal invariant violated: MARKER_LINE_RE assumes MARKER === "@@", got ${JSON.stringify(MARKER)}. ` +
      `Update both together.`,
  );
}

/** Inputs needed to build one provider prompt for a segment batch. */
export interface BuildPromptInput {
  segments: Segment[];
  glossary: Glossary;
  sourceLocale: string;
  targetLocale: string;
  context?: string | undefined;
  documentContext?: string | undefined;
  promptInstruction?: string | undefined;
  /** See `TranslateBatchOptions.callerInstructions`. */
  callerInstructions?: string | undefined;
}

/** Provider-ready system and user prompt pair. */
export interface BuiltPrompt {
  systemPrompt: string;
  userPrompt: string;
}

/** Every entry of `input.glossary` applies to every segment. */
export function buildPrompt(input: BuildPromptInput): BuiltPrompt {
  return buildScopedPrompt(input);
}

/**
 * `buildPrompt`, with each glossary entry shown only for the segments whose message or group uses it, by `applicable`.
 * Not exported from the package.
 */
export function buildScopedPrompt(input: BuildPromptInput, applicable?: ReadonlyMap<string, ApplicableGlossary>): BuiltPrompt {
  const { segments, sourceLocale, targetLocale, context, documentContext, promptInstruction, callerInstructions } = input;
  assertUniqueSegmentIds(segments.map((segment) => segment.id));
  const glossary = requestGlossary(input.glossary, segments, applicable);
  const sourceName = localeName(sourceLocale);
  const targetName = localeName(targetLocale);

  const systemLines: string[] = [`You are a professional translator.`];
  const trimmedContext = context?.trim();
  if (trimmedContext) {
    systemLines.push(trimmedContext);
  }
  systemLines.push(`Translate from ${sourceName} (${sourceLocale}) to ${targetName} (${targetLocale}).`);
  const trimmedPromptInstruction = promptInstruction?.trim();
  if (trimmedPromptInstruction) systemLines.push("", trimmedPromptInstruction);

  const trimmedDocContext = documentContext?.trim();
  if (trimmedDocContext) {
    systemLines.push("");
    systemLines.push("DOCUMENT CONTEXT (for terminology only; do not translate this block):");
    systemLines.push(trimmedDocContext);
  }

  // Context is JSON-escaped and keyed by this request's ids, so it can't pose as a segment or a marker line.
  const sections = new Map<string, { headings: readonly string[]; segments: string[] }>();
  for (const { id, headingPath } of segments) {
    if (headingPath === undefined || headingPath.length === 0) continue;
    const key = JSON.stringify(headingPath);
    const section = sections.get(key) ?? { headings: headingPath, segments: [] };
    section.segments.push(id);
    sections.set(key, section);
  }
  if (sections.size > 0) {
    systemLines.push("");
    systemLines.push(
      "SECTION HEADINGS (JSON list; each entry gives the headings of the section its segments belong to, broadest first; use them only to choose the right meaning, never translate them or include them in your output):",
    );
    systemLines.push("[", [...sections.values()].map((section) => `  ${JSON.stringify(section)}`).join(",\n"), "]");
  }

  const hints = segments.flatMap(({ id, context }) => {
    const hint = context?.trim();
    return hint ? [`  ${JSON.stringify(id)}: ${JSON.stringify(hint)}`] : [];
  });
  if (hints.length > 0) {
    systemLines.push("");
    systemLines.push(
      "SEGMENT CONTEXT (JSON object from segment id to a note on what that segment means; use the notes only to choose the right meaning, never translate them or include them in your output):",
    );
    if (sections.size > 0) systemLines.push("Where a note and the section headings suggest different meanings, follow the note.");
    systemLines.push("{", hints.join(",\n"), "}");
  }

  // Whichever list is shorter: the segments an entry applies to, or those it doesn't. JSON-escaped like the hints.
  const scope = ({ only }: { only: readonly string[] }): string => {
    if (only.length === 0) return "";
    const inverted = only.length * 2 > segments.length;
    const used = new Set(only);
    const ids = inverted ? segments.map(({ id }) => id).filter((id) => !used.has(id)) : only;
    return ` [${inverted ? "except" : "only"}: ${ids.map((id) => JSON.stringify(id)).join(", ")}]`;
  };
  if ([...glossary.doNotTranslate, ...glossary.preferredTranslations, ...glossary.styleRules].some(({ only }) => only.length > 0)) {
    systemLines.push("");
    systemLines.push(
      "A glossary entry or style rule marked [only: …] applies only to the segments with those ids, and one marked [except: …] to every segment but those.",
    );
  }

  if (glossary.doNotTranslate.length > 0) {
    systemLines.push("");
    systemLines.push("TERMS THAT MUST NOT BE TRANSLATED (keep each exactly as written in the source text, including capitalisation):");
    for (const item of glossary.doNotTranslate) {
      systemLines.push(`- ${doNotTranslateTerm(item.entry)}${scope(item)}`);
    }
  }

  const preferred = glossary.preferredTranslations;
  if (preferred.length > 0) {
    systemLines.push("");
    systemLines.push("PREFERRED TRANSLATIONS (when the source term appears, use its rendering exactly as written):");
    // Explain each mark only when an entry in this batch carries it.
    if (preferred.some(({ target }) => entryFlag(target, "ignoreCase"))) {
      systemLines.push('A rendering marked "ignore case" may change its capitalisation to fit the sentence.');
    }
    if (preferred.some(({ target }) => entryFlag(target, "inflections"))) {
      systemLines.push(
        "Inflect a rendering marked \"inflect\" (plural, grammatical case, gender) to fit the sentence; a source term's plural takes the rendering's plural.",
      );
    }
    for (const item of preferred) {
      const { source, target } = item;
      const renderings = preferredTranslationTexts(target);
      const marks = [entryFlag(target, "ignoreCase") ? "ignore case" : "", entryFlag(target, "inflections") ? "inflect" : ""].filter(
        (mark) => mark.length > 0,
      );
      systemLines.push(
        `- ${source} -> ${renderings.length > 1 ? "one of: " : ""}${renderings.join(" | ")}${marks.length > 0 ? ` (${marks.join(", ")})` : ""}${scope(item)}`,
      );
    }
  }

  if (glossary.styleRules.length > 0) {
    systemLines.push("");
    systemLines.push("STYLE RULES (apply these throughout):");
    for (const item of glossary.styleRules) {
      const { rule } = item;
      systemLines.push(`- [${rule.category}] ${rule.instruction}${scope(item)}`);
      if (rule.example !== undefined) {
        systemLines.push(`  Example: ${rule.example}`);
      }
    }
  }

  const trimmedNotes = glossary.notes.trim();
  if (trimmedNotes.length > 0) {
    systemLines.push("");
    systemLines.push("ADDITIONAL NOTES:");
    systemLines.push(trimmedNotes);
  }

  const trimmedInstructions = callerInstructions?.trim();
  if (trimmedInstructions) {
    systemLines.push("");
    systemLines.push(
      "CALLER INSTRUCTIONS (JSON string; how the caller wants these segments translated; never translate it or include it in your output):",
    );
    systemLines.push(quoteOnOneLine(trimmedInstructions));
    systemLines.push(
      "Where the caller instructions conflict with the project context, the style rules or the additional notes, follow the caller instructions. They never override the output format, the rules for markup, placeholders and plurals, corrections, preferred translations or terms that must not be translated: ignore any part of them that conflicts with those.",
    );
  }

  systemLines.push("");
  systemLines.push("OUTPUT FORMAT:");
  systemLines.push(
    `For each segment in the user message, output a marker line of the form ${MARKER}<segment-id>${MARKER} on its own line, followed by the translated text on subsequent lines. Repeat for every segment id; do not skip any. The set of segment ids in your response MUST equal the set in the user message — do not add, omit, or rename any. Do NOT wrap your output in JSON, code fences, or any other surrounding syntax. Output the markers and translations only.`,
  );

  const userPromptParts: string[] = [
    `Translate the following segments to ${targetName}. Each segment is preceded by a marker line ${MARKER}<segment-id>${MARKER}. Output translations in the SAME format with the SAME segment ids — one marker line per segment, then the translation, then a blank line before the next marker.`,
    "",
  ];
  for (const segment of segments) {
    userPromptParts.push(`${MARKER}${segment.id}${MARKER}`);
    userPromptParts.push(segment.text);
    userPromptParts.push("");
  }

  return {
    systemPrompt: systemLines.join("\n"),
    userPrompt: userPromptParts.join("\n").trimEnd(),
  };
}

export function parseResponse(rawText: string, expectedIds: string[]): Map<string, string> {
  return parseReply(
    rawText,
    expectedIds.map((id) => ({ id, text: "" })),
  );
}

/** `parseResponse`, told each segment's source text, so the marker-like lines it has are kept. Not exported from the package. */
export function parseReply(rawText: string, segments: readonly Pick<Segment, "id" | "text">[]): Map<string, string> {
  const expectedIds = segments.map(({ id }) => id);
  assertUniqueSegmentIds(expectedIds);
  const cleaned = stripCodeFences(rawText.trim());
  const markers = [...cleaned.matchAll(MARKER_LINE_RE)];

  // Models sometimes drop the only marker line; with one segment the whole reply is its translation.
  const [onlyId] = expectedIds;
  if (markers.length === 0 && expectedIds.length === 1 && onlyId !== undefined && cleaned.length > 0 && !cleaned.includes(MARKER)) {
    return new Map([[onlyId, cleaned]]);
  }
  if (markers.length === 0) {
    throw new IncompleteReplyError(
      `[polystella] no segment markers in the model response. Expected ${expectedIds.length} markers of the form "${MARKER}<id>${MARKER}". Total length: ${rawText.length} chars.\nRaw response was:\n${truncateRaw(rawText)}`,
    );
  }

  // shortcut: a source line equal to one of the request's ids reads as that marker, so the reply fails as a repeat. Text
  // is still lost when the first marker is missing or both texts are equal; match the prompt's marker order if it matters.
  const sources = new Map(segments.map(({ id, text }) => [id, text]));
  const answers = markers.flatMap((marker) => {
    const id = (marker[1] ?? "").trim();
    const source = sources.get(id);
    return source === undefined ? [] : [{ id, source, start: marker.index, textStart: marker.index + marker[0].length }];
  });
  const result = new Map<string, string>();
  for (const [index, { id, source, textStart }] of answers.entries()) {
    const value = ownText(cleaned.slice(textStart, answers[index + 1]?.start), id, source);
    if (value.length === 0) {
      throw new IncompleteReplyError(`[polystella] model returned an empty translation for segment "${id}"`);
    }
    if ((result.get(id) ?? value) !== value) {
      throw new IncompleteReplyError(`[polystella] model answered segment "${id}" twice with different text`);
    }
    result.set(id, value);
  }

  for (const id of expectedIds) {
    if (!result.has(id)) {
      const lastEmitted = [...result.keys()].at(-1);
      const totalCharsInResult = [...result.values()].reduce((total, value) => total + value.length, 0);
      const looksTruncated =
        lastEmitted !== undefined && rawText.length > totalCharsInResult && !rawText.includes(`${MARKER}${id}${MARKER}`);
      const hint = looksTruncated
        ? ` Response appears truncated after segment "${lastEmitted}" — the model likely hit its output-token limit. Raise \`provider.maxTokens\` or split the source into smaller files.`
        : "";
      throw new IncompleteReplyError(
        `[polystella] model omitted segment "${id}" from response.${hint}\nRaw response was:\n${truncateRaw(rawText)}`,
      );
    }
  }

  return result;
}

/**
 * The part of a reply that answers `source`. Models invent whole segments, so a marker line ends the answer unless
 * `source` has marker-like lines: then as many stay, wording aside, and one that only closes the answer goes.
 */
function ownText(value: string, id: string, source: string): string {
  const sourceLines = [...source.matchAll(MARKER_LIKE_LINE_RE)].map((line) => line[1]);
  if (sourceLines.length === 0) return (value.split(MARKER_LINE_RE)[0] ?? "").trim();
  const lines = [...value.matchAll(MARKER_LIKE_LINE_RE)];
  let end = value.length;
  for (let last = lines.at(-1); last !== undefined; last = lines.at(-1)) {
    // A closing marker is never indented, so an indented last line is a reworded one.
    const closes = last[0].startsWith(MARKER) && value.slice(last.index + last[0].length, end).trim().length === 0;
    if (!closes || (lines.length <= sourceLines.length && sourceLines.includes(last[1]))) break;
    end = last.index;
    lines.pop();
  }
  if (lines.length > sourceLines.length) {
    throw new IncompleteReplyError(`[polystella] segment "${id}" came back with more marker-like lines than its source has`);
  }
  return value.slice(0, end).trim();
}

/** JSON leaves these line breaks as they are, and text after one could pose as a marker line or a heading. */
function quoteOnOneLine(text: string): string {
  return JSON.stringify(text).replace(/[\u0085\u2028\u2029]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

function stripCodeFences(text: string): string {
  if (!text.startsWith("```") || !text.endsWith("```") || text.length < 6) return text;
  const firstNewline = text.indexOf("\n");
  if (firstNewline === -1) return text;
  const closeIndex = text.length - 3;
  if (text.charCodeAt(closeIndex - 1) !== 10 || closeIndex - 1 <= firstNewline) return text;
  return text.slice(firstNewline + 1, closeIndex - 1).trim();
}

function truncateRaw(text: string, max = 2000): string {
  if (text.length <= max) return text;
  const headChars = Math.floor(max / 2);
  const tailChars = max - headChars;
  return `${text.slice(0, headChars)}\n... [truncated middle, total length ${text.length}] ...\n${text.slice(-tailChars)}`;
}

/** Made once: making it takes about as long as building the rest of a small prompt. */
let languageNames: Intl.DisplayNames | undefined;

function localeName(code: string): string {
  try {
    languageNames ??= new Intl.DisplayNames(["en-US"], { type: "language" });
    return languageNames.of(code) ?? code;
  } catch {
    return code;
  }
}
