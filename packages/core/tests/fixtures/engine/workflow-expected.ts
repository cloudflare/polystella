// What the workflows in workflow.ts must give on Node and on workerd alike.
import { BOOKSHOP_DOCUMENT } from "./json.js";
import { BOOKSHOP_DOCUMENT_CONTEXT, BOOKSHOP_TRANSLATIONS, FALLBACK_MODEL, MAIN_MODEL, PREVIEW_HINT, type PromptView } from "./workflow.js";

const KEPT_FILLS = {
  "book.actions.open": "Abrir",
  "shop.status.open": "Aberto",
  greeting: "Olá, {{name}}",
  "ledger.save": "Guardar no Ledger",
};

/** The first request: every empty key, each hint from the context file, and each glossary entry scoped to its key. */
const FIRST_CATALOG_PROMPT: PromptView = {
  model: MAIN_MODEL,
  messages: ["book.actions.open", "shop.status.open", "greeting", "ledger.save", "checkout.cta"],
  hints: {
    "book.actions.open": "Button that opens a sample chapter.",
    "shop.status.open": "Status: the shop is open right now.",
    "checkout.cta": "Button on the basket page.",
  },
  glossary: ['- Ledger [only: "ledger.save"]', '- checkout -> caixa [only: "checkout.cta"]'],
  corrections: [],
};

/** A resend: the checkout button alone, with its own hint, its own glossary entry and the previous answer's problem. */
const checkoutResend = (model: string, previousAnswer: string): PromptView => ({
  model,
  messages: ["checkout.cta"],
  hints: { "checkout.cta": "Button on the basket page." },
  glossary: ["- checkout -> caixa"],
  corrections: [
    "- Segment checkout.cta",
    `  Previous answer: ${previousAnswer}`,
    `  Problem: Button labels fit 12 characters; this has ${previousAnswer.length}.`,
  ],
});

const keptOutcomes = Object.entries(KEPT_FILLS).map(([id, translation]) => ({
  id,
  status: "translated",
  modelId: MAIN_MODEL,
  attempts: 1,
  translation,
}));

export const CATALOG_WITH_FALLBACK = {
  dict: { ...KEPT_FILLS, "checkout.cta": "Ir à caixa", "basket.title": "Cesto" },
  filled: ["book.actions.open", "checkout.cta", "greeting", "ledger.save", "shop.status.open"],
  failedKeys: [],
  // maxRetries 2: the main model's first call and one retry, then the last call goes to the fallback model.
  calls: 3,
  prompts: [
    FIRST_CATALOG_PROMPT,
    checkoutResend(MAIN_MODEL, "Avançar para a caixa"),
    checkoutResend(FALLBACK_MODEL, "Seguir para a caixa"),
  ],
  outcomes: [
    ...keptOutcomes,
    { id: "checkout.cta", status: "translated", modelId: FALLBACK_MODEL, attempts: 3, translation: "Ir à caixa" },
  ],
  usage: {
    [MAIN_MODEL]: { calls: 2, inputTokens: 240, outputTokens: 60 },
    [FALLBACK_MODEL]: { calls: 1, inputTokens: 40, outputTokens: 10 },
  },
  unpricedModels: [FALLBACK_MODEL],
  summary: `3 model calls, 280 input / 70 output tokens, estimated cost $0.0002 (tokens × list price), no price for ${FALLBACK_MODEL} (left out of the estimate)`,
};

export const CATALOG_WITHOUT_FALLBACK = {
  dict: { ...KEPT_FILLS, "checkout.cta": "", "basket.title": "Cesto" },
  filled: ["book.actions.open", "greeting", "ledger.save", "shop.status.open"],
  failedKeys: ["checkout.cta"],
  calls: 3,
  prompts: [FIRST_CATALOG_PROMPT, checkoutResend(MAIN_MODEL, "Avançar para a caixa"), checkoutResend(MAIN_MODEL, "Seguir para a caixa")],
  outcomes: [
    ...keptOutcomes,
    {
      id: "checkout.cta",
      status: "failed",
      modelId: MAIN_MODEL,
      attempts: 3,
      codes: ["BLOCKED_BY_VALIDATOR"],
      reasons: ["Button labels fit 12 characters; this has 22."],
    },
  ],
  usage: { [MAIN_MODEL]: { calls: 3, inputTokens: 280, outputTokens: 70 } },
  unpricedModels: [],
  summary: "3 model calls, 280 input / 70 output tokens, estimated cost $0.0003 (tokens × list price)",
};

const FIRST_HALF = ["title", "sections[0].heading", "sections[1].heading", "sections[0].blurb"];
const SECOND_HALF = ["tags[0]", "tags[1]", "shipping.note", "preview.text"];
const PREVIEW_HINTS = { "preview.text": PREVIEW_HINT };
const CATALOGUE_ENTRY = '- catalogue -> catálogo (ignore case) [only: "title"]';
const EUROS_ENTRY = '- euros [only: "shipping.note"]';

/** Every selected string translated, every other value kept, re-indented as the JSON adapter writes it. */
const BOOKSHOP_DOCUMENT_AFTER = JSON.stringify(
  {
    ...BOOKSHOP_DOCUMENT,
    title: "Catálogo de primavera",
    sections: [
      { heading: "Poesia", blurb: "Versos curtos para noites longas." },
      { heading: "Mapas", blurb: "" },
    ],
    tags: ["novo", "autografado", 2026],
    shipping: { note: "Entrega grátis acima de 30 euros." },
    preview: { ...BOOKSHOP_DOCUMENT.preview, text: "Abrir" },
  },
  null,
  2,
);

export const JSON_WITH_SPLIT = {
  output: BOOKSHOP_DOCUMENT_AFTER,
  // maxRetries 2: the cut-off call, then one call per half.
  calls: 3,
  prompts: [
    {
      model: MAIN_MODEL,
      messages: [...FIRST_HALF, ...SECOND_HALF],
      hints: PREVIEW_HINTS,
      glossary: [EUROS_ENTRY, CATALOGUE_ENTRY],
      corrections: [],
      documentContext: BOOKSHOP_DOCUMENT_CONTEXT,
    },
    {
      model: MAIN_MODEL,
      messages: FIRST_HALF,
      hints: {},
      glossary: [CATALOGUE_ENTRY],
      corrections: [],
      documentContext: BOOKSHOP_DOCUMENT_CONTEXT,
    },
    {
      model: MAIN_MODEL,
      messages: SECOND_HALF,
      hints: PREVIEW_HINTS,
      glossary: [EUROS_ENTRY],
      corrections: [],
      documentContext: BOOKSHOP_DOCUMENT_CONTEXT,
    },
  ],
  outcomes: [...FIRST_HALF, ...SECOND_HALF].map((id) => ({
    id,
    status: "translated",
    modelId: MAIN_MODEL,
    // The cut-off call and its half's call.
    attempts: 2,
    translation: BOOKSHOP_TRANSLATIONS[id],
  })),
  // The cut-off call reports its tokens too.
  usage: { [MAIN_MODEL]: { calls: 3, inputTokens: 640, outputTokens: 160 } },
  unpricedModels: [],
  summary: "3 model calls, 640 input / 160 output tokens, estimated cost $0.0006 (tokens × list price)",
};

const LEDGER_PROBLEM = '"Ledger" must stay exactly as written';

/** A resend of the two segments still missing the term, with what each previous answer got wrong. */
const ledgerResend = (model: string): PromptView => ({
  model,
  messages: ["fixable", "stuck"],
  hints: {},
  glossary: ["- Ledger"],
  corrections: [
    "- Segment fixable",
    "  Previous answer: Guardar no Livro",
    `  Problem: ${LEDGER_PROBLEM}`,
    "- Segment stuck",
    "  Previous answer: Definições do Livro",
    `  Problem: ${LEDGER_PROBLEM}`,
  ],
});

const FIRST_LEDGER_PROMPT: PromptView = {
  model: MAIN_MODEL,
  messages: ["ok", "fixable", "stuck"],
  hints: {},
  // The term is in two of the three segments, so the entry names the one it skips.
  glossary: ['- Ledger [except: "ok"]'],
  corrections: [],
};

export const SEGMENTS_WITHOUT_CHAIN = {
  threw: `GlossaryMismatchError: [polystella] translation missed glossary entries in 2 segment(s), first "fixable": ${LEDGER_PROBLEM}`,
  // maxRetries 2: the first call and two resends, all to the main model.
  calls: 3,
  prompts: [FIRST_LEDGER_PROMPT, ledgerResend(MAIN_MODEL), ledgerResend(MAIN_MODEL)],
};

export const SEGMENTS_WITH_CHAIN = {
  translations: { ok: "Abrir", fixable: "Guardar no Ledger" },
  calls: 3,
  prompts: [FIRST_LEDGER_PROMPT, ledgerResend(MAIN_MODEL), ledgerResend(FALLBACK_MODEL)],
  outcomes: [
    { id: "ok", status: "translated", modelId: MAIN_MODEL, attempts: 1, translation: "Abrir" },
    { id: "fixable", status: "translated", modelId: FALLBACK_MODEL, attempts: 3, translation: "Guardar no Ledger" },
    { id: "stuck", status: "failed", modelId: FALLBACK_MODEL, attempts: 3, codes: ["GLOSSARY_MISMATCH"], reasons: [LEDGER_PROBLEM] },
  ],
  usage: {
    [MAIN_MODEL]: { calls: 2, inputTokens: 200, outputTokens: 50 },
    [FALLBACK_MODEL]: { calls: 1, inputTokens: 80, outputTokens: 20 },
  },
  unpricedModels: [FALLBACK_MODEL],
  summary: `3 model calls, 280 input / 70 output tokens, estimated cost $0.0002 (tokens × list price), no price for ${FALLBACK_MODEL} (left out of the estimate)`,
};
