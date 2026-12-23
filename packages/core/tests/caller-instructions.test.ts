import { describe, expect, it } from "vitest";

import { translateCatalogEntries, type TranslateCatalogEntriesOptions } from "../src/catalog/translate.js";
import {
  estimatePromptTokens,
  OutputExhaustedError,
  translateSegments,
  type Glossary,
  type Segment,
  type TranslateSegmentsOptions,
} from "../src/index.js";
import { markerReply, promptSegments, scriptedTranslator, type RecordedCall, type ScriptedReply } from "./fixtures/engine/fakes.js";

interface CallerTexts {
  documentContext?: string;
  callerInstructions?: string;
}

const glossary: Glossary = {
  version: "1",
  doNotTranslate: ["Crumb"],
  preferredTranslations: { basket: { translation: "cesto", ignoreCase: true }, oven: "forno" },
  styleRules: [
    { category: "tone", instruction: "Address the reader formally.", example: "you -> o senhor" },
    { category: "shop", instruction: "Keep basket labels short.", when: { terms: ["basket"] } },
    { category: "kitchen", instruction: "Name kitchen tools in full.", when: { terms: ["oven"] } },
  ],
  notes: "Readers live in Portugal.",
};
const base = { glossary, sourceLocale: "en", targetLocale: "pt-PT", context: "A neighbourhood bakery." };

const segments: Segment[] = [
  {
    id: "bread",
    text: "Fresh [bread](https://example.com/bread) daily.",
    markup: "markdown",
    headingPath: ["Shop", "Bakery"],
    context: "Sign in the shop window",
  },
  { id: "basket", text: "Your basket is empty." },
  { id: "news", text: "Crumb is our newsletter." },
];
const entries = [
  { key: "save", source: "Save" },
  { key: "greeting", source: "Hi {{name}}" },
  { key: "files", source: "{{count, plural, one {# file} other {# files}}}" },
  { key: "basket", source: "Your basket" },
];
const icuEntries = entries.map(({ key, source }) => ({
  key,
  source: source.replaceAll("{{", "{").replaceAll("}}}", "}}").replace("name}}", "name}"),
}));

/** Answers every segment so that it passes Core's checks. */
const good: ScriptedReply = ({ userPrompt }) =>
  markerReply(promptSegments(userPrompt).map(({ id, text }) => [id, `PT:${text.replace("basket", "cesto")}`]));
/** Fails every segment that has a placeholder, a plural or a preferred translation. */
const bad: ScriptedReply = ({ userPrompt }) => markerReply(promptSegments(userPrompt).map(({ id }) => [id, "Errado Crumb"]));
const exhausted = () => new OutputExhaustedError({ modelId: "test/main", maxTokens: 64 });

type CallOptions = Pick<TranslateSegmentsOptions & TranslateCatalogEntriesOptions, "maxRetries" | "maxPromptTokens" | "inputTokenBudget">;
type Run = (texts: CallerTexts, replies: ScriptedReply[], fallback?: ScriptedReply[], options?: CallOptions) => Promise<RecordedCall[]>;

const throughSegments =
  (document: Segment[]): Run =>
  async (texts, replies, fallback = [], options = {}) => {
    const translator = scriptedTranslator(replies, { modelId: "test/main" });
    const next = scriptedTranslator(fallback, { modelId: "test/next" });
    const promptInstruction = "Keep Markdown markers.";
    await translateSegments({
      ...base,
      translator,
      fallbackTranslators: [next],
      segments: document,
      promptInstruction,
      ...options,
      ...texts,
    });
    return [...translator.calls, ...next.calls];
  };
const throughCatalog =
  (catalog: Pick<TranslateCatalogEntriesOptions, "entries" | "messageSyntax">): Run =>
  async (texts, replies, fallback = [], options = {}) => {
    const translator = scriptedTranslator(replies, { modelId: "test/main" });
    const next = scriptedTranslator(fallback, { modelId: "test/next" });
    const messageContext = { save: "Button that saves a recipe" };
    await translateCatalogEntries({ ...base, translator, fallbackTranslators: [next], ...catalog, messageContext, ...options, ...texts });
    return [...translator.calls, ...next.calls];
  };

const PATHS: Array<[string, Run]> = [
  ["segments", throughSegments(segments)],
  ["catalog", throughCatalog({ entries })],
  ["icu catalog", throughCatalog({ entries: icuEntries, messageSyntax: "icu" })],
];

/** Every kind of provider call Core makes, each returning the prompts it sent. */
const CALLS: Array<[string, (run: Run, texts: CallerTexts) => Promise<RecordedCall[]>]> = [
  ["first call", (run, texts) => run(texts, [good])],
  ["batches packed by size", (run, texts) => run(texts, [good, good, good, good], [], { inputTokenBudget: 1 })],
  [
    "batch split by the prompt ceiling",
    async (run, texts) => {
      const [whole] = await run(texts, [good]);
      return run(texts, [good, good, good, good], [], { maxPromptTokens: estimatePromptTokens(whole!) - 1 });
    },
  ],
  ["smaller requests after output exhaustion", (run, texts) => run(texts, [exhausted(), good], [good], { maxRetries: 2 })],
  ["retry", (run, texts) => run(texts, [new Error("busy"), good], [], { maxRetries: 1 })],
  ["corrective resend", (run, texts) => run(texts, [bad, good], [], { maxRetries: 1 })],
  ["fallback model", (run, texts) => run(texts, [new Error("busy"), new Error("busy")], [good], { maxRetries: 2 })],
];

/** Every prompt the calls send, in order; a repeated prompt only names the one it equals. */
async function recordAll(texts: CallerTexts, paths = PATHS): Promise<string> {
  const parts: string[] = [];
  const seen = new Map<string, string>();
  for (const [path, run] of paths) {
    for (const [kind, record] of CALLS) {
      for (const [index, call] of (await record(run, texts)).entries()) {
        const name = `${path}, ${kind}, prompt ${index + 1}`;
        const prompt = `${call.systemPrompt}\n##### user\n${call.userPrompt}`;
        const earlier = seen.get(prompt);
        parts.push(`##### ${name}\n${earlier === undefined ? prompt : `(same as ${earlier})`}\n`);
        if (earlier === undefined) seen.set(prompt, name);
      }
    }
  }
  return parts.join("\n");
}

// Recorded before `callerInstructions` existed; hosts' cached results depend on these bytes.
describe("prompts without caller instructions", () => {
  it("stay byte for byte as recorded, on both paths and in every kind of call", async () => {
    await expect(await recordAll({})).toMatchFileSnapshot("./fixtures/prompts-without-caller-texts.txt");
  });

  it("stay byte for byte as recorded for documents that set a document context", async () => {
    const recorded = await recordAll({ documentContext: "Title: Care for your oven" }, [["segments", throughSegments(segments)]]);
    await expect(recorded).toMatchFileSnapshot("./fixtures/prompts-with-document-context.txt");
  });
});
