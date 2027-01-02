import type { Job, JobErrorCount, JobResult, JobStatus } from "./contract.js";

// What the API answers for a job in each state, for the API's description, for screens and for tests. Plain data without any
// import at run time, so the web app may load it. tests/job-contract.test.ts gets the same from the storage.

/** Four messages of a catalog, into three locales. */
const TEXTS = 4;

type JobLocale = Job["locales"][string];
const locale = (status: JobLocale["status"], succeeded: number, failed: number, ...errors: JobErrorCount[]): JobLocale => ({
  status,
  counts: { total: TEXTS, completed: succeeded + failed, succeeded, failed },
  errors,
});

const CANCELLED = "The job was cancelled before this text was translated";
const PLACEHOLDER = "The translation lost, added or changed a placeholder";
const NO_ANSWER = "The model provider couldn't answer";
const TOO_LATE = "Time ran out before this text was translated";

const accepted = {
  id: "7d0c2a52-6f0e-4d0b-9a35-0f7a3c1f2b11",
  owner: "service-account:shop-ci",
  project: "bookshop",
  source: "default",
  targetLocales: ["fr-FR", "pt-PT", "de-DE"],
  createdAt: "2027-01-31T09:30:00.000Z",
  deadlineAt: "2027-02-01T09:30:00.000Z",
  contentExpired: false,
};
const started = { ...accepted, startedAt: "2027-01-31T09:30:02.000Z" };
const ended = {
  ...started,
  endedAt: "2027-01-31T09:31:10.000Z",
  contentExpiresAt: "2027-02-07T09:31:10.000Z",
  metadataExpiresAt: "2027-03-02T09:31:10.000Z",
};
const success = {
  ...ended,
  status: "success",
  counts: { total: 12, completed: 12, succeeded: 12, failed: 0 },
  locales: { "fr-FR": locale("success", 4, 0), "pt-PT": locale("success", 4, 0), "de-DE": locale("success", 4, 0) },
} satisfies Job;

/** `expired` is a job whose texts are gone; it can have any of the last four states. */
export const JOB_EXAMPLES = {
  queued: {
    ...accepted,
    status: "queued",
    counts: { total: 12, completed: 0, succeeded: 0, failed: 0 },
    locales: { "fr-FR": locale("queued", 0, 0), "pt-PT": locale("queued", 0, 0), "de-DE": locale("queued", 0, 0) },
  },
  running: {
    ...started,
    status: "running",
    counts: { total: 12, completed: 7, succeeded: 6, failed: 1 },
    locales: { "fr-FR": locale("success", 4, 0), "pt-PT": locale("running", 2, 1), "de-DE": locale("queued", 0, 0) },
  },
  cancelling: {
    ...started,
    status: "cancelling",
    counts: { total: 12, completed: 6, succeeded: 6, failed: 0 },
    locales: {
      "fr-FR": locale("success", 4, 0),
      "pt-PT": locale("running", 2, 0),
      "de-DE": locale("cancelled", 0, 0, { code: "CANCELLED", message: CANCELLED, count: 4 }),
    },
  },
  success,
  partial: {
    ...ended,
    status: "partial",
    counts: { total: 12, completed: 12, succeeded: 7, failed: 5 },
    locales: {
      "fr-FR": locale("success", 4, 0),
      "pt-PT": locale("partial", 3, 1, { code: "PLACEHOLDER_MISMATCH", message: PLACEHOLDER, count: 1 }),
      "de-DE": locale("failed", 0, 4, { code: "PROVIDER_ERROR", message: NO_ANSWER, count: 4 }),
    },
  },
  failed: {
    ...ended,
    status: "failed",
    counts: { total: 12, completed: 12, succeeded: 0, failed: 12 },
    locales: {
      "fr-FR": locale("failed", 0, 4, { code: "PROVIDER_ERROR", message: NO_ANSWER, count: 4 }),
      "pt-PT": locale(
        "failed",
        0,
        4,
        { code: "PROVIDER_ERROR", message: NO_ANSWER, count: 3 },
        { code: "DEADLINE_EXCEEDED", message: TOO_LATE, count: 1 },
      ),
      "de-DE": locale("failed", 0, 4, { code: "DEADLINE_EXCEEDED", message: TOO_LATE, count: 4 }),
    },
  },
  cancelled: {
    ...ended,
    status: "cancelled",
    counts: { total: 12, completed: 6, succeeded: 6, failed: 0 },
    locales: {
      "fr-FR": locale("success", 4, 0),
      "pt-PT": locale("cancelled", 2, 0, { code: "CANCELLED", message: CANCELLED, count: 2 }),
      "de-DE": locale("cancelled", 0, 0, { code: "CANCELLED", message: CANCELLED, count: 4 }),
    },
  },
  expired: { ...success, contentExpired: true },
} satisfies Record<JobStatus | "expired", Job>;

const used = {
  warnings: [],
  usage: {
    calls: 1,
    inputTokens: 420,
    cachedInputTokens: 0,
    outputTokens: 60,
    reasoningTokens: 0,
    complete: true,
    estimatedCostUsd: 0.0002,
  },
  cache: { hits: 0, misses: TEXTS, bypassed: 0 },
};
const translated = { ...used, modelsUsed: ["@cf/openai/gpt-oss-120b"] };
const untranslated = { ...used, status: "failed" as const, modelsUsed: [] };

const KEYS = ["cart.title", "cart.empty", "checkout.pay", "checkout.total"];
const errorsFor = (code: JobResult["errors"][number]["code"], message: string, keys = KEYS): JobResult["errors"] =>
  keys.map((segment) => ({ code, message, segment }));

const french: JobResult = {
  ...translated,
  status: "success",
  content: {
    "cart.title": "Panier",
    "cart.empty": "Votre panier est vide",
    "checkout.pay": "Payer",
    "checkout.total": "Total : {amount}",
  },
  errors: [],
};
const portuguese: JobResult = {
  ...translated,
  status: "success",
  content: {
    "cart.title": "Carrinho",
    "cart.empty": "O seu carrinho está vazio",
    "checkout.pay": "Pagar",
    "checkout.total": "Total: {amount}",
  },
  errors: [],
};
const german: JobResult = {
  ...translated,
  status: "success",
  content: {
    "cart.title": "Warenkorb",
    "cart.empty": "Ihr Warenkorb ist leer",
    "checkout.pay": "Bezahlen",
    "checkout.total": "Summe: {amount}",
  },
  errors: [],
};

/** The results of the examples that are over, by target locale. A locale that was cancelled before it started has none. */
export const JOB_RESULT_EXAMPLES = {
  success: { "fr-FR": french, "pt-PT": portuguese, "de-DE": german },
  partial: {
    "fr-FR": french,
    "pt-PT": {
      ...translated,
      status: "partial",
      content: { "cart.title": "Carrinho", "cart.empty": "O seu carrinho está vazio", "checkout.pay": "Pagar" },
      errors: errorsFor("PLACEHOLDER_MISMATCH", PLACEHOLDER, ["checkout.total"]),
    },
    "de-DE": { ...untranslated, errors: errorsFor("PROVIDER_ERROR", NO_ANSWER) },
  },
  failed: {
    "fr-FR": { ...untranslated, errors: errorsFor("PROVIDER_ERROR", NO_ANSWER) },
    "pt-PT": {
      ...untranslated,
      errors: [
        ...errorsFor("PROVIDER_ERROR", NO_ANSWER, KEYS.slice(0, 3)),
        ...errorsFor("DEADLINE_EXCEEDED", TOO_LATE, ["checkout.total"]),
      ],
    },
    "de-DE": { ...untranslated, errors: errorsFor("DEADLINE_EXCEEDED", TOO_LATE) },
  },
  cancelled: {
    "fr-FR": french,
    "pt-PT": {
      ...translated,
      status: "partial",
      content: { "cart.title": "Carrinho", "cart.empty": "O seu carrinho está vazio" },
      errors: errorsFor("CANCELLED", CANCELLED, ["checkout.pay", "checkout.total"]),
    },
  },
} satisfies Record<string, Record<string, JobResult>>;
