// Web APIs only: the Node and workerd tests run these workflows with their own build of Core and expect the same trace.
import type { jsonAdapter } from "../../../src/adapters/index.js";
import type { flattenCatalog } from "../../../src/catalog/index.js";
import type { translateUiStringsForLocale } from "../../../src/catalog/translate.js";
import type {
  createModelPriceLookup,
  formatUsageSummary,
  Glossary,
  summarizeUsage,
  TokenUsage,
  TranslationOutcome,
  TranslationValidator,
  translateSegments,
} from "../../../src/index.js";
import type { createWorkersAIHttpTranslator } from "../../../src/providers/workers-ai.js";

import { fakeFetch, jsonResponse, markerReply, promptSegments, sseResponse } from "./fakes.js";
import { BOOKSHOP_DOCUMENT_FIELDS, BOOKSHOP_DOCUMENT_PATH, BOOKSHOP_DOCUMENT_SOURCE } from "./json.js";

/** The parts of Core a workflow runs, from `src` on Node and from the built package on workerd. */
export interface Engine {
  translateSegments: typeof translateSegments;
  translateUiStringsForLocale: typeof translateUiStringsForLocale;
  flattenCatalog: typeof flattenCatalog;
  jsonAdapter: typeof jsonAdapter;
  createWorkersAIHttpTranslator: typeof createWorkersAIHttpTranslator;
  createModelPriceLookup: typeof createModelPriceLookup;
  summarizeUsage: typeof summarizeUsage;
  formatUsageSummary: typeof formatUsageSummary;
}

/** Streamed by default, so its replies arrive as server-sent events. */
export const MAIN_MODEL = "@cf/deepseek-ai/deepseek-v4.1-flash-1017";
/** Replies with one JSON body. */
export const FALLBACK_MODEL = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";

type Messages = ReadonlyArray<{ id: string; text: string }>;
/** One scripted call to a model: the reply text for the messages its prompt carried, and why it stopped. */
type ModelTurn = (messages: Messages) => { reply: string; finishReason?: "stop" | "length" };

/**
 * A Workers AI account behind a fake `fetch`: each model answers its calls with its turns in order. Every call reports
 * 40 input and 10 output tokens per message. The main model must ask for a stream and the fallback model must not, so
 * the streamed path can't go untested. A call that breaks either rule, or has no turn left, fails with a permanent 400.
 */
function fakeWorkersAIAccount(turns: Readonly<Record<string, readonly ModelTurn[]>>) {
  const calls: Array<{ modelId: string; systemPrompt: string; userPrompt: string }> = [];
  const fetchImpl = fakeFetch(({ url, init }) => {
    const modelId = url.slice(url.indexOf("/ai/run/") + "/ai/run/".length);
    const body = JSON.parse(String(init?.body)) as { messages: Array<{ role: string; content: string }>; stream?: boolean };
    const content = (role: string) => body.messages.find((message) => message.role === role)?.content ?? "";
    const turn = turns[modelId]?.[calls.filter((call) => call.modelId === modelId).length];
    calls.push({ modelId, systemPrompt: content("system"), userPrompt: content("user") });
    const messages = promptSegments(content("user"));
    let answer;
    try {
      if ((body.stream === true) !== (modelId === MAIN_MODEL)) throw new Error(`unexpected stream setting for ${modelId}`);
      if (turn === undefined) throw new Error(`no scripted turn left for ${modelId}`);
      answer = turn(messages);
    } catch (error) {
      return new Response(error instanceof Error ? error.message : "fake account error", { status: 400 });
    }
    const usage = { prompt_tokens: 40 * messages.length, completion_tokens: 10 * messages.length };
    if (body.stream !== true) return jsonResponse({ success: true, errors: [], messages: [], result: { response: answer.reply, usage } });
    const middle = Math.floor(answer.reply.length / 2);
    const frame = (data: unknown) => `data: ${JSON.stringify(data)}\n\n`;
    const events = [
      frame({ choices: [{ index: 0, delta: { content: answer.reply.slice(0, middle) } }] }),
      frame({ choices: [{ index: 0, delta: { content: answer.reply.slice(middle) }, finish_reason: answer.finishReason ?? "stop" }] }),
      frame({ choices: [], usage }),
      "data: [DONE]\n\n",
    ].join("");
    // Network chunks that cut a frame mid-line.
    return sseResponse([events.slice(0, 37), events.slice(37)]);
  });
  return { fetchImpl, calls };
}

/** A turn that answers every message from `table`, keyed by what `keyOf` makes of the message id. */
function answerFrom(table: Readonly<Record<string, string>>, keyOf: (id: string) => string = (id) => id): ModelTurn {
  return (messages) => ({
    reply: markerReply(
      messages.map(({ id }) => {
        const text = table[keyOf(id)];
        if (text === undefined) throw new Error(`no scripted answer for ${keyOf(id)}`);
        return [id, text];
      }),
    ),
  });
}

/** The lines under the line starting with `header`, up to the next blank line. Headers are as prompt.ts and corrections.ts write them. */
function section(prompt: string, header: string): string[] {
  const lines = prompt.split("\n");
  const start = lines.findIndex((line) => line.startsWith(header));
  if (start === -1) return [];
  const end = lines.indexOf("", start + 1);
  return lines.slice(start + 1, end === -1 ? undefined : end);
}

/** What one model call carried, with message ids spelled as `rename` gives them. */
export interface PromptView {
  model: string;
  messages: string[];
  /** Segment context per message, as the prompt's SEGMENT CONTEXT block sent it. */
  hints: Record<string, string>;
  /** Do-not-translate and preferred-translation lines, with the messages each applies to. */
  glossary: string[];
  /** The CORRECTIONS block: what a resend says was wrong with the previous answer. */
  corrections: string[];
  documentContext?: string;
}

function promptView(call: { modelId: string; systemPrompt: string; userPrompt: string }, rename: (text: string) => string): PromptView {
  const hintLines = section(call.systemPrompt, "SEGMENT CONTEXT").filter((line) => !line.startsWith("Where a note"));
  let hints: Record<string, string> = {};
  try {
    if (hintLines.length > 0) hints = JSON.parse(hintLines.join("\n")) as Record<string, string>;
  } catch {
    throw new Error(`the SEGMENT CONTEXT block is not JSON:\n${hintLines.join("\n")}`);
  }
  const terms = [
    ...section(call.systemPrompt, "TERMS THAT MUST NOT BE TRANSLATED"),
    ...section(call.systemPrompt, "PREFERRED TRANSLATIONS"),
  ];
  const documentContext = section(call.systemPrompt, "DOCUMENT CONTEXT").join("\n");
  return {
    model: call.modelId,
    messages: promptSegments(call.userPrompt).map(({ id }) => rename(id)),
    hints: Object.fromEntries(Object.entries(hints).map(([id, hint]) => [rename(id), hint])),
    glossary: terms.filter((line) => line.startsWith("- ")).map(rename),
    corrections: section(call.systemPrompt, "CORRECTIONS").map(rename),
    ...(documentContext === "" ? {} : { documentContext }),
  };
}

/** Each outcome as plain data, in the result's order. */
function outcomeRows(outcomes: ReadonlyMap<string, TranslationOutcome> | undefined) {
  return [...(outcomes ?? [])].map(([id, outcome]) =>
    outcome.status === "translated"
      ? { id, status: outcome.status, modelId: outcome.modelId, attempts: outcome.attempts, translation: outcome.translation }
      : {
          id,
          status: outcome.status,
          modelId: outcome.modelId,
          attempts: outcome.attempts,
          codes: outcome.codes,
          reasons: outcome.reasons,
        },
  );
}

/** Calls and tokens per model, and the usage summary a host logs, with only the main model priced. */
async function accounting(engine: Engine, usage: ReadonlyMap<string, TokenUsage> | undefined) {
  const byModel = new Map(usage ?? []);
  const prices = engine.createModelPriceLookup({ prices: { [MAIN_MODEL]: { inputPerMillion: 0.5, outputPerMillion: 2 } } });
  const summary = await engine.summarizeUsage(byModel, prices);
  return {
    usage: Object.fromEntries(
      [...byModel].map(([model, { calls, inputTokens, outputTokens }]) => [model, { calls, inputTokens, outputTokens }]),
    ),
    unpricedModels: summary.unpricedModels,
    summary: engine.formatUsageSummary(summary),
  };
}

// --- A mixed catalog: hints from a context file, a host validator, and an optional fallback chain ---

/** The source catalog, nested as a catalog file is. */
export const SHOP_CATALOG = {
  book: { actions: { open: "Open" } },
  shop: { status: { open: "Open" } },
  basket: { title: "Basket" },
  greeting: "Hello {{name}}",
  ledger: { save: "Save to the Ledger" },
  checkout: { cta: "Go to checkout" },
};

/** The context file beside it: hints keyed like the catalog. */
export const SHOP_CONTEXT_FILE = {
  book: { actions: { open: "Button that opens a sample chapter." } },
  shop: { status: { open: "Status: the shop is open right now." } },
  checkout: { cta: "Button on the basket page." },
};

/** The keys the run sends, in the order Core numbers them (`catalog:0`, `catalog:1`, …). */
export const PENDING_KEYS = ["book.actions.open", "shop.status.open", "greeting", "ledger.save", "checkout.cta"];

/** The `pt-PT` catalog before the run: one key was filled by an earlier run, so it is never sent. */
export const SHOP_LOCALE_BEFORE: Record<string, string> = {
  ...Object.fromEntries(PENDING_KEYS.map((key) => [key, ""])),
  "basket.title": "Cesto",
};

export const SHOP_GLOSSARY: Glossary = {
  version: "",
  doNotTranslate: ["Ledger"],
  preferredTranslations: { checkout: "caixa" },
  styleRules: [],
  notes: "",
};

/** A host check: button labels fit 12 characters. */
export const BUTTON_LENGTH_VALIDATOR: TranslationValidator = ({ translations }) =>
  translations.flatMap(({ segment, translation }) =>
    ["book.actions.open", "checkout.cta"].includes(segment.id) && translation.length > 12
      ? [
          {
            id: segment.id,
            severity: "blocking" as const,
            rule: "max-length",
            message: `Button labels fit 12 characters; this has ${translation.length}.`,
          },
        ]
      : [],
  );

const catalogKey = (id: string) => PENDING_KEYS[Number(id.slice("catalog:".length))] ?? id;
const renameCatalogIds = (text: string) => text.replace(/catalog:\d+/g, catalogKey);

/** The main model's first answer: every key passes Core's checks, and the checkout button is too long. */
const FIRST_ANSWER = {
  "book.actions.open": "Abrir",
  "shop.status.open": "Aberto",
  greeting: "Olá, {{name}}",
  "ledger.save": "Guardar no Ledger",
  "checkout.cta": "Avançar para a caixa",
};

export interface CatalogWorkflowOptions {
  /** Pass the fallback model as a fallback chain after the main model. */
  fallback: boolean;
  maxRetries: number;
}

/**
 * Fills the `pt-PT` catalog the way the catalog CLI does: flattened source and context file, a glossary, a host
 * validator, and Workers AI models over a fake `fetch`. The main model keeps answering the checkout button too long;
 * the fallback model, when chained, answers it short.
 */
export async function runCatalogWorkflow(engine: Engine, options: CatalogWorkflowOptions) {
  const account = fakeWorkersAIAccount({
    [MAIN_MODEL]: [
      answerFrom(FIRST_ANSWER, catalogKey),
      answerFrom({ "checkout.cta": "Seguir para a caixa" }, catalogKey),
      answerFrom({ "checkout.cta": "Continuar para a caixa" }, catalogKey),
    ],
    [FALLBACK_MODEL]: [answerFrom({ "checkout.cta": "Ir à caixa" }, catalogKey)],
  });
  const model = (modelId: string) =>
    engine.createWorkersAIHttpTranslator({ accountId: "acct", apiToken: "token", modelId, maxTokens: 512, fetchImpl: account.fetchImpl });
  const result = await engine.translateUiStringsForLocale({
    translator: model(MAIN_MODEL),
    ...(options.fallback ? { fallbackTranslators: [model(FALLBACK_MODEL)] } : {}),
    glossary: SHOP_GLOSSARY,
    sourceDict: engine.flattenCatalog(SHOP_CATALOG),
    localeDict: SHOP_LOCALE_BEFORE,
    messageContext: engine.flattenCatalog(SHOP_CONTEXT_FILE),
    sourceLocale: "en",
    targetLocale: "pt-PT",
    maxRetries: options.maxRetries,
    validator: BUTTON_LENGTH_VALIDATOR,
  });
  return {
    dict: result.dict,
    filled: result.filled,
    failedKeys: result.tokenFailures.map(({ key }) => key),
    calls: account.calls.length,
    prompts: account.calls.map((call) => promptView(call, renameCatalogIds)),
    outcomes: outcomeRows(result.outcomes),
    ...(await accounting(engine, result.usage)),
  };
}

// --- Nested JSON fields: segment hints, document context, and a reply cut off at the output token limit ---

// Terms in the document context apply to every message, so it names none.
export const BOOKSHOP_DOCUMENT_CONTEXT = "Product data for an online bookshop.";

export const BOOKSHOP_GLOSSARY: Glossary = {
  version: "",
  doNotTranslate: ["euros"],
  // "Catálogo" starts the title, so the rendering may change its capitalisation.
  preferredTranslations: { catalogue: { translation: "catálogo", ignoreCase: true } },
  styleRules: [],
  notes: "",
};

export const PREVIEW_HINT = "Button that opens a sample chapter.";

/** What the model answers for each selected field. */
export const BOOKSHOP_TRANSLATIONS: Readonly<Record<string, string>> = {
  title: "Catálogo de primavera",
  "sections[0].heading": "Poesia",
  "sections[1].heading": "Mapas",
  "sections[0].blurb": "Versos curtos para noites longas.",
  "tags[0]": "novo",
  "tags[1]": "autografado",
  "shipping.note": "Entrega grátis acima de 30 euros.",
  "preview.text": "Abrir",
};

/**
 * Translates nested JSON fields with today's defaults (no fallback chain, no partial results) and Astro's
 * `maxRetries: 2`. The main model's first reply runs out of output tokens, so the batch goes out as two halves.
 */
export async function runJsonWorkflow(engine: Engine) {
  const parsed = engine.jsonAdapter.parse(BOOKSHOP_DOCUMENT_SOURCE);
  const segments = engine.jsonAdapter
    .extractSegments(parsed, BOOKSHOP_DOCUMENT_SOURCE, {
      sourcePath: BOOKSHOP_DOCUMENT_PATH,
      translatableKeys: { "data/**": BOOKSHOP_DOCUMENT_FIELDS },
    })
    // A hint the caller attaches to one segment.
    .map((segment) => (segment.id === "preview.text" ? { ...segment, context: PREVIEW_HINT } : segment));
  const cutOff: ModelTurn = (messages) => ({
    reply: `${markerReply(messages.slice(0, 2).map(({ id }) => [id, BOOKSHOP_TRANSLATIONS[id] ?? ""]))}\n\n@@${messages[2]?.id ?? ""}@@\nVersos cur`,
    finishReason: "length",
  });
  const account = fakeWorkersAIAccount({ [MAIN_MODEL]: [cutOff, answerFrom(BOOKSHOP_TRANSLATIONS), answerFrom(BOOKSHOP_TRANSLATIONS)] });
  const result = await engine.translateSegments({
    translator: engine.createWorkersAIHttpTranslator({
      accountId: "acct",
      apiToken: "token",
      modelId: MAIN_MODEL,
      maxTokens: 512,
      fetchImpl: account.fetchImpl,
    }),
    segments,
    glossary: BOOKSHOP_GLOSSARY,
    documentContext: BOOKSHOP_DOCUMENT_CONTEXT,
    sourceLocale: "en",
    targetLocale: "pt-PT",
    maxRetries: 2,
  });
  return {
    output: engine.jsonAdapter.applyTranslations(parsed, BOOKSHOP_DOCUMENT_SOURCE, result.translations),
    calls: account.calls.length,
    prompts: account.calls.map((call) => promptView(call, (text) => text)),
    outcomes: outcomeRows(result.outcomes),
    ...(await accounting(engine, result.usage)),
  };
}

// --- Document segments that keep failing the glossary check: the call budget, the fallback chain and partial results ---

export const LEDGER_GLOSSARY: Glossary = { ...SHOP_GLOSSARY, preferredTranslations: {} };

export const LEDGER_SEGMENTS = [
  { id: "ok", text: "Open" },
  { id: "fixable", text: "Save to the Ledger" },
  { id: "stuck", text: "Ledger settings" },
];

/** The main model drops the term "Ledger" every time it is asked. */
const LEDGER_DROPPED = { ok: "Abrir", fixable: "Guardar no Livro", stuck: "Definições do Livro" };

/**
 * Translates segments the glossary check keeps rejecting, with `maxRetries: 2`. Without `chain` it runs on today's
 * defaults: every resend goes to the main model, and the call throws once the budget is spent. With it, the fallback
 * model takes the third call and `partialResults` reports what is still wrong as outcomes instead of throwing.
 */
export async function runSegmentWorkflow(engine: Engine, options: { chain: boolean }) {
  const account = fakeWorkersAIAccount({
    [MAIN_MODEL]: [answerFrom(LEDGER_DROPPED), answerFrom(LEDGER_DROPPED), answerFrom(LEDGER_DROPPED)],
    [FALLBACK_MODEL]: [answerFrom({ fixable: "Guardar no Ledger", stuck: LEDGER_DROPPED.stuck })],
  });
  const model = (modelId: string) =>
    engine.createWorkersAIHttpTranslator({ accountId: "acct", apiToken: "token", modelId, maxTokens: 512, fetchImpl: account.fetchImpl });
  const run = {
    translator: model(MAIN_MODEL),
    segments: LEDGER_SEGMENTS,
    glossary: LEDGER_GLOSSARY,
    sourceLocale: "en",
    targetLocale: "pt-PT",
    maxRetries: 2,
  };
  const trace = () => ({ calls: account.calls.length, prompts: account.calls.map((call) => promptView(call, (text) => text)) });
  if (!options.chain) {
    const error = await engine.translateSegments(run).then(
      () => undefined,
      (caught: unknown) => caught,
    );
    return { threw: error instanceof Error ? `${error.name}: ${error.message}` : String(error), ...trace() };
  }
  const result = await engine.translateSegments({ ...run, fallbackTranslators: [model(FALLBACK_MODEL)], partialResults: true });
  return {
    translations: Object.fromEntries(result.translations),
    ...trace(),
    outcomes: outcomeRows(result.outcomes),
    ...(await accounting(engine, result.usage)),
  };
}
