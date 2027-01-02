import * as z from "zod";
import { openCodes } from "../../translation/codes.js";
import { RESULT_CODES, type TranslationResultCode, answerSchema } from "../../translation/outcomes.js";
import { IDEMPOTENCY_KEY, type TranslationRequestErrorCode, translationRequestSchema } from "../../translation/request.js";
import { type Answer, defineOperation, errorAnswer, errorSchema, requestId } from "./operation.js";

/** The HTTP status for each reason a translation request fails: 4xx when the caller has to change something. */
export const TRANSLATION_STATUS: Record<TranslationRequestErrorCode | TranslationResultCode, number> = {
  INVALID_REQUEST: 400,
  UNKNOWN_OPTION: 400,
  SOURCE_LOCALE_REQUIRED: 400,
  SAME_LOCALE: 400,
  FORMAT_REQUIRED: 400,
  OPTION_NOT_ALLOWED: 400,
  INVALID_FIELDS: 400,
  FIELDS_REQUIRED: 400,
  INVALID_HINTS: 400,
  INVALID_CONTENT: 400,
  NOTHING_TO_TRANSLATE: 400,
  SOURCE_NOT_AVAILABLE: 403,
  TARGET_NOT_AVAILABLE: 403,
  MODEL_NOT_AVAILABLE: 403,
  REQUEST_TOO_LARGE: 413,
  SEGMENT_TOO_LARGE: 413,
  OUTPUT_TOO_LONG: 413,
  REQUEST_IN_PROGRESS: 409,
  IDEMPOTENCY_KEY_REUSED: 409,
  ANSWER_NOT_KEPT: 409,
  CANCELLED: 499,
  MODEL_SETTINGS_INVALID: 500,
  GLOSSARY_UNAVAILABLE: 500,
  // Not 502: Cloudflare can replace an origin's 502 or 504 body with its own error page, and the caller needs this one.
  // https://developers.cloudflare.com/support/troubleshooting/http-status-codes/cloudflare-5xx-errors/error-502-504
  TRANSLATION_FAILED: 500,
  DEADLINE_EXCEEDED: 504,
  TRANSLATION_OFF: 501,
};

/** The codes whose answer says in `Retry-After` when to send the same request again. */
const SENT_AGAIN_LATER: (keyof typeof TRANSLATION_STATUS)[] = ["REQUEST_IN_PROGRESS"];

const STATUS_MEANINGS: Record<number, string> = {
  400: "Change the request. error says what.",
  403: "Use a content source, target locales and a model that the service account may use.",
  409: "About the Idempotency-Key.",
  413: "Send less at a time.",
  499: "The caller left, so nobody reads this answer.",
  500: "The app couldn't translate. Don't retry blindly: a failed translation may have been paid for.",
  501: "Translation is off.",
  504:
    "Time ran out before anything was translated. error says whether to send less or to try again later. An answer without " +
    "results ended before any call to a model, so nothing was paid.",
};

const REFUSAL_CODES: Record<TranslationRequestErrorCode, string> = {
  INVALID_REQUEST: "The request isn't valid. error says what.",
  UNKNOWN_OPTION: "The request has an option the API doesn't know.",
  SOURCE_NOT_AVAILABLE: "Name a project and a content source that the service account may translate.",
  TARGET_NOT_AVAILABLE: "The service account can't translate this content source into one of the target locales.",
  MODEL_NOT_AVAILABLE: "The model in model.id isn't allowed for every target locale.",
  SOURCE_LOCALE_REQUIRED: "Set sourceLocale: the project has no source locale.",
  SAME_LOCALE: "A target locale is the one the content is written in.",
  FORMAT_REQUIRED: "Set format: content that isn't a string needs one.",
  OPTION_NOT_ALLOWED: "An option can't be used with this format or model.",
  INVALID_FIELDS: "fields, or the content source's saved fields, can't be used.",
  FIELDS_REQUIRED: "Set fields: this format needs a selection.",
  INVALID_HINTS: "A hint in context.hints names no text to translate.",
  INVALID_CONTENT: "content can't be read in this format.",
  NOTHING_TO_TRANSLATE: "The content has no text to translate.",
  REQUEST_TOO_LARGE: "The request is over a limit, which error names. Send fewer target locales, or split the content.",
  SEGMENT_TOO_LARGE: "One text is too long for one model call. Split the text that error names, or shorten what is sent beside it.",
  TRANSLATION_OFF: "This installation has no model provider.",
  MODEL_SETTINGS_INVALID: "The saved model settings don't work. Someone who runs the app has to fix them. Nothing was sent to a model.",
  GLOSSARY_UNAVAILABLE: "The published glossary can't be read. Nothing was sent to a model.",
  REQUEST_IN_PROGRESS:
    "The first request with this Idempotency-Key still runs. Or it crashed, or its answer couldn't be saved: then, after its " +
    "time limit, one repeat runs and pays again. Send the same request again after Retry-After seconds.",
  IDEMPOTENCY_KEY_REUSED: "Another request was sent with this Idempotency-Key. Send this one with a new key.",
  ANSWER_NOT_KEPT:
    "The first request with this Idempotency-Key finished and was paid for, but a repeat can't get its answer: it was too " +
    "large to keep, or all kept answers together had no room left, or it can't be read back. A new key translates and pays again.",
  DEADLINE_EXCEEDED: "Time ran out before anything was sent to a model, so nothing was paid. Try again later.",
  CANCELLED: "The caller left before there was a result.",
};

/** No project, content source or model: no two installations share those. */
const EXAMPLE_REQUEST = { content: "Save your changes before you leave.", sourceLocale: "en", targetLocales: ["pt-PT"] };

const EXAMPLE_USAGE = { calls: 1, inputTokens: 412, cachedInputTokens: 0, outputTokens: 18, reasoningTokens: 0, complete: true };

/** What EXAMPLE_REQUEST gets back. The model's id is made up, as every installation offers its own. */
const EXAMPLE_ANSWER = {
  requestId: "2f1c8a4e-7b1d-4c6a-9e2f-5a0d3b8c1e47",
  status: "success",
  results: {
    "pt-PT": {
      status: "success",
      content: "Guarde as suas alterações antes de sair.",
      modelsUsed: ["example-model"],
      warnings: [],
      errors: [],
      usage: EXAMPLE_USAGE,
      cache: { hits: 0, misses: 1, bypassed: 0 },
    },
  },
  usage: EXAMPLE_USAGE,
};

const TIMEOUT_USAGE = { ...EXAMPLE_USAGE, inputTokens: 0, outputTokens: 0, complete: false };

/** A request that ran out of time still lists each locale, with why. */
const EXAMPLE_TIMEOUT = {
  requestId: EXAMPLE_ANSWER.requestId,
  error: "Time ran out before anything was translated. Send fewer texts or locales at a time",
  code: "DEADLINE_EXCEEDED",
  status: "failed",
  results: {
    "pt-PT": {
      status: "failed",
      modelsUsed: [],
      warnings: [],
      errors: [{ code: "DEADLINE_EXCEEDED", message: "Time ran out before this text was translated", segment: "1" }],
      usage: TIMEOUT_USAGE,
      cache: { hits: 0, misses: 1, bypassed: 0 },
    },
  },
  usage: TIMEOUT_USAGE,
};

const failedSchema = z.intersection(answerSchema, z.unknown().meta({ required: ["error", "code"] })).meta({ id: "TranslationFailed" });

/** Every status a failed translation can have, with the codes that lead to it. */
function translationFailures(): Record<number, Answer> {
  return Object.fromEntries(
    [...new Set(Object.values(TRANSLATION_STATUS))].map((status): [number, Answer] => {
      const codes = (Object.keys(TRANSLATION_STATUS) as (keyof typeof TRANSLATION_STATUS)[]).filter(
        (code) => TRANSLATION_STATUS[code] === status,
      );
      const refusals = codes.filter((code): code is TranslationRequestErrorCode => code in REFUSAL_CODES);
      const schemas = [
        ...(refusals.length === 0 ? [] : [z.object({ error: z.string(), code: openCodes(refusals, REFUSAL_CODES), requestId })]),
        ...(RESULT_CODES.some((code) => codes.includes(code)) ? [failedSchema] : []),
        ...(status === 500 ? [errorSchema] : []),
      ];
      const [only, ...others] = schemas;
      return [
        status,
        {
          description: STATUS_MEANINGS[status] ?? "",
          schema: others.length === 0 && only ? only : z.union(schemas),
          ...(codes.some((code) => SENT_AGAIN_LATER.includes(code)) ? { headers: ["Retry-After"] } : {}),
          ...(status === TRANSLATION_STATUS.DEADLINE_EXCEEDED ? { example: EXAMPLE_TIMEOUT } : {}),
        },
      ];
    }),
  );
}

export const translateOperations = [
  defineOperation({
    id: "translate",
    method: "POST",
    path: "/api/v1/translate",
    params: {},
    summary: "Translate text, a catalog or a document",
    description:
      "Translates into every target locale in one answer, guided by the content source's published glossary. Needs translate " +
      "on the content source, for every target locale. Only an account that also has glossary:read on the source sees which " +
      "glossary entries were missed, in details.",
    requestHeaders: {
      "Idempotency-Key": {
        description:
          "Makes a request safe to send again: while the first one's answer is kept, the same request with the same key gets " +
          "it, with replayOf, and no model is called. It is kept for replayMs after the first request finished; after that " +
          "the key runs and pays again. An answer that is too large, or finds no room within replayBytes, isn't kept: a repeat " +
          "gets ANSWER_NOT_KEPT. Use a new random key, such as a UUID, for each new request. A request that was refused, " +
          "failed completely or lost its caller keeps no answer, so it runs again.",
        pattern: IDEMPOTENCY_KEY,
      },
    },
    audience: "public",
    signIn: "serviceAccount",
    timed: true,
    assertOffered: ({ assertTranslates }) => assertTranslates(),
    body: {
      schema: translationRequestSchema.meta({ id: "TranslationRequest" }),
      example: EXAMPLE_REQUEST,
      maxBytes: ({ requestLimits }) => requestLimits.bytes,
      coded: true,
    },
    answers: {
      200: {
        description: "At least one locale has content. Some texts can still have failed: read each locale's status.",
        schema: answerSchema,
        example: EXAMPLE_ANSWER,
      },
      401: errorAnswer("No valid service account key or machine identity."),
      415: errorAnswer("Send the body as application/json."),
      ...translationFailures(),
    },
    handle: (asked, { translate }) => translate(asked),
  }),
];
