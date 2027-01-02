import { GLOSSARY_ENTRY_FLAGS, type GlossaryInflectionRules } from "@cloudflare/polystella-core";

import type { BundleStyleRule, GlossaryBundle, LocaleGlossary } from "../releases.js";
import { DEFAULT_TRANSLATION_LIMITS, type TranslationLimits } from "../translation/limits.js";
import { PROBLEM_CODES, RESULT_CODES, type TranslationProblemCode, type TranslationResultCode } from "../translation/outcomes.js";
import { IDEMPOTENCY_KEY, type TranslationRequestErrorCode } from "../translation/request.js";
import { translationSchemas } from "../translation/schemas.js";
import { ID } from "./parse.js";

/**
 * The document's own version, apart from the package's. The major number is the one in the URL. Raise the minor number for
 * anything added (a route, option, field, status or code) or any other compatible change, and the patch for wording.
 */
const API_VERSION = "1.4.0";

type Schema = Record<string, unknown>;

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
  MODEL_SETTINGS_INVALID:
    "The saved model settings, or the installation's own model setup, don't work. Someone who runs the app has to fix them. Nothing " +
    "was sent to a model.",
  GLOSSARY_UNAVAILABLE: "The published glossary can't be read. Nothing was sent to a model.",
  REQUEST_IN_PROGRESS:
    "The first request with this Idempotency-Key still runs. Or it crashed, or its answer couldn't be saved: then, after its " +
    "time limit, one repeat runs and pays again. Send the same request again after Retry-After seconds.",
  IDEMPOTENCY_KEY_REUSED: "Another request was sent with this Idempotency-Key. Send this one with a new key.",
  ANSWER_NOT_KEPT:
    "The first request with this Idempotency-Key finished and was paid for, but a repeat can't get its answer: it was too " +
    "large to keep, or all kept answers together had no room left, or it can't be read back. A new key translates and pays again.",
  DEADLINE_EXCEEDED: "Time ran out before anything was sent to a model, so nothing was paid. Try again later.",
  CAPACITY_UNAVAILABLE:
    "No call to a model could start in time: every place for calls is taken, the provider asked to wait, or the app can't tell. " +
    "Nothing was sent, so nothing was paid. Send the same request again after Retry-After seconds, also with the same Idempotency-Key.",
  CANCELLED: "The caller left before there was a result.",
};

const RESULT_CODE_MEANINGS: Record<TranslationResultCode, string> = {
  TRANSLATION_FAILED:
    "No locale has usable text. Each locale's errors say why. Retrying pays for the calls again, also when retryAfterSeconds says when " +
    "some of the texts may get their turn.",
  DEADLINE_EXCEEDED:
    "Time ran out before any locale had usable text. When error says that the model provider limits how much may be sent to it, or " +
    "that nothing was sent to a model, try again later. Otherwise, or if it keeps happening, send fewer texts or locales at a time.",
  CAPACITY_UNAVAILABLE:
    "No locale has usable text, only because no call to a model could start in time. Nothing was sent, so nothing was paid. Send the " +
    "same request again after Retry-After seconds, also with the same Idempotency-Key.",
  OUTPUT_TOO_LONG: "Every translation is longer than the model may write in one reply. Send shorter texts.",
  INVALID_CONTENT: "No message of the catalog is valid ICU.",
};

const PROBLEM_MEANINGS: Record<TranslationProblemCode, string> = {
  PLACEHOLDER_MISMATCH: "The translation lost, added or changed a placeholder.",
  MARKUP_MISMATCH: "The translation changed a link, code, a component or another part that isn't wording.",
  INVALID_MESSAGE: "The translation isn't a valid message, or its plural forms are wrong for the locale.",
  INVALID_SOURCE_MESSAGE: "The message isn't valid ICU, so it wasn't sent.",
  GLOSSARY_MISMATCH: "A preferred translation or a term to keep was missed: an error or a warning, by the entry's own setting.",
  UNTRANSLATED: "The model returned the text untranslated. If it should stay the same, add its words to Do not translate and publish.",
  BLOCKED_BY_VALIDATOR: "A check refused the translation.",
  INCOMPLETE_REPLY: "The model's reply was incomplete or malformed.",
  OUTPUT_TOO_LONG: "The translation is longer than the model may write in one reply.",
  SEGMENT_TOO_LARGE: "The text and what is sent beside it are too long for one model call.",
  DEADLINE_EXCEEDED: "Time ran out before this text was translated.",
  CAPACITY_UNAVAILABLE:
    "A call to a model couldn't start in time for this text. When this is the only code a text has in a locale, the text wasn't sent " +
    "to a model in this request, not even as part of a larger batch. With another code beside it, it may have been sent and paid.",
  PROVIDER_ERROR: "The model provider couldn't answer.",
  STRUCTURE_CHANGED: "The translated document no longer has the structure it was sent with, so the locale has no content.",
  NO_GLOSSARY: "A warning: the release has no glossary for this locale, so none was used.",
};

const LIMITS: Record<keyof TranslationLimits, string> = {
  bytes: "Bytes in the body of a request.",
  depth: "Lists and objects inside each other, in JSON, YAML, TOML and catalogs.",
  values: "Everything in that data: lists, objects, texts, numbers and the rest.",
  locales: "Target locales.",
  texts: "Texts to translate: paragraphs, messages or selected values.",
  translations: "Texts × target locales.",
  documentBytes: "Bytes of the texts to translate × target locales. Catalogs have no such limit.",
  inputTokens: "Estimated tokens of all prompts for all target locales, before any retry.",
  timeMs:
    "Milliseconds from the start of a request to its answer. Signing in and reading the glossary count too. What is finished by " +
    "then is the answer.",
  replayMs: "Milliseconds an answer is kept to give it again for the same Idempotency-Key.",
  replayBytes: "Bytes of all these kept answers together, in the whole installation. One that finds no room isn't kept.",
};

const DESCRIPTION = `Translate content with a team's published glossaries, and fetch those glossaries for builds. The web app's own routes, and those that ask to publish glossary changes, aren't part of this document.

**Signing in.** Send a service account key as \`Authorization: Bearer cst_…\`, or use a machine identity that the installation's sign-in verified, and no \`Authorization\` header. \`/health\` and \`/ready\` need neither, unless something in front of the app blocks them.

**Request IDs.** Every answer from the app has an \`X-Request-Id\` header, and every JSON error from it has the same value as \`requestId\`. An unexpected error answers \`500\` with \`error\` and \`requestId\`. A server or proxy in front of the app can answer on its own, without either.

**Addresses.** An address the app doesn't have answers \`404\`, and one that takes another method \`405\` with \`Allow\`, both before sign-in. \`HEAD\` works wherever \`GET\` does.

**Compatibility.** Within version 1, answers can gain fields and codes at any time: accept the ones you don't know. Requests are strict: an option the API doesn't know is refused with \`UNKNOWN_OPTION\`. The keys inside \`content\` and \`context.hints\` are yours.

**Partial results.** Each paragraph, message or selected text succeeds or fails alone. A translation can answer \`200\` with some texts in their original words, or left out of a catalog, so check \`status\` for each locale before you publish its \`content\`.

**Limits of a translation request.** These are the defaults, and an installation can change them. A request over one is refused. Three refuse nothing: after \`timeMs\` you get what is finished, or a \`504\` when no locale has usable text, \`replayMs\` says how long an answer is kept, and \`replayBytes\` how much room all kept answers have. A few fixed limits also protect the app from content that is slow to read, and \`error\` says which one a request is over.

| Limit | Default | What it counts |
| :---- | :------ | :------------- |
${Object.entries(LIMITS)
  .map(([name, what]) => `| \`${name}\` | ${DEFAULT_TRANSLATION_LIMITS[name as keyof TranslationLimits]} | ${what} |`)
  .join("\n")}`;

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

/** A made-up content source's bundle. */
const EXAMPLE_BUNDLE = {
  project: "example-project",
  source: "default",
  release: 3,
  locales: {
    "pt-PT": {
      version: "2",
      doNotTranslate: ["Acme"],
      preferredTranslations: { changes: "alterações" },
      styleRules: [{ category: "tone", instruction: "Address the reader formally." }],
    },
  },
} satisfies GlossaryBundle;

const text = (description?: string): Schema => ({ type: "string", ...(description === undefined ? {} : { description }) });
const list = (items: Schema, description?: string): Schema => ({
  type: "array",
  items,
  ...(description === undefined ? {} : { description }),
});
const record = (values: Schema, description?: string): Schema => ({
  type: "object",
  additionalProperties: values,
  ...(description === undefined ? {} : { description }),
});
/** An object in an answer, which stays open: readers must accept fields they don't know. */
const object = (properties: Record<string, Schema>, required: string[], description?: string): Schema => ({
  type: "object",
  properties,
  ...(required.length === 0 ? {} : { required }),
  ...(description === undefined ? {} : { description }),
});
const ref = (name: string): Schema => ({ $ref: `#/components/schemas/${name}` });

/** Codes that can grow, so never an `enum`: a client generated from one would break on a new code. */
const openCodes = (codes: string[], meanings: Record<string, string>): Schema => ({
  type: "string",
  description: ["New codes may be added, so accept others. Known codes:", "", ...codes.map((c) => `- \`${c}\`: ${meanings[c]}`)].join("\n"),
  "x-extensible-enum": codes,
});

const requestId = text("The same as the X-Request-Id header.");
const retryAfterSeconds = { type: "integer", description: "The same as the Retry-After header." };

const flags = {
  ignoreCase: { type: "boolean", description: "Match the term in any capitalisation. Default false." },
  inflections: { type: "boolean", description: "Match the term's other forms too. Default false." },
  warnOnly: { type: "boolean", description: "A missed entry only warns. Default: the value of inflections." },
} satisfies Record<(typeof GLOSSARY_ENTRY_FLAGS)[number], Schema>;

const styleRule = {
  category: text(),
  instruction: text(),
  when: {
    anyOf: [object({ terms: list(text()) }, ["terms"]), object({ pattern: text("A JavaScript regular expression.") }, ["pattern"])],
    description: "Absent when the rule is always sent. Otherwise it is sent only with texts that contain one of terms, or match pattern.",
  },
} satisfies Record<keyof BundleStyleRule, Schema>;

const localeGlossary = {
  version: text("Changes when this locale's glossary does."),
  doNotTranslate: list(
    { anyOf: [text(), object({ term: text(), ...flags }, ["term"])] },
    "Terms to keep as they are. A plain string has the default settings.",
  ),
  preferredTranslations: record(
    {
      anyOf: [
        text(),
        object({ translation: { anyOf: [text(), { type: "array", items: text(), minItems: 1 }] }, ...flags }, ["translation"]),
      ],
    },
    "By source term. A list holds several equally approved translations.",
  ),
  styleRules: list(object(styleRule, ["category", "instruction"])),
} satisfies Record<keyof LocaleGlossary | "version", Schema>;

const inflectionRule = {
  suffixes: list({ type: "array", prefixItems: [text(), text()], minItems: 2, maxItems: 2 }, "Pairs of a word ending and its replacement."),
  words: list(list(text()), "Groups of forms of one word."),
} satisfies Record<keyof GlossaryInflectionRules[string], Schema>;

const bundle = {
  project: text(),
  source: text("The content source."),
  release: { type: "integer", description: "Counts the releases of this content source." },
  locales: record(ref("LocaleGlossary"), "Every locale of the content source, by locale tag."),
  inflectionRules: record(
    object(inflectionRule, []),
    "By language. Left out when there are none. A list that a language doesn't set keeps PolyStella's built-in one.",
  ),
} satisfies Record<keyof GlossaryBundle, Schema>;

const requestIdHeader = { "X-Request-Id": { $ref: "#/components/headers/X-Request-Id" } };

const answer = (description: string, schema: Schema, headers: Schema = {}, example?: object) => ({
  description,
  headers: { ...requestIdHeader, ...headers },
  content: { "application/json": { schema, ...(example ? { example } : {}) } },
});

const STATUS_MEANINGS: Record<number, string> = {
  400: "Change the request. error says what.",
  403: "Use a content source, target locales and a model that the service account may use.",
  409: "About the Idempotency-Key.",
  413: "Send less at a time.",
  499: "The caller left, so nobody reads this answer.",
  500: "The app couldn't translate. Don't retry blindly: a failed translation may have been paid for.",
  501: "Translation is off.",
  503:
    "No call to a model could start in time, so nothing was sent and nothing was paid. Send the same request again after Retry-After " +
    "seconds, also with the same Idempotency-Key. Only an installation that shares its AI capacity answers this.",
  504:
    "Time ran out before anything was translated. error says whether to send less or to try again later. An answer without " +
    "results ended before any call to a model, so nothing was paid.",
};

/** Every status a failed translation can have, from the codes the app maps to them. */
function translationFailures(statusOf: Record<TranslationRequestErrorCode | TranslationResultCode, number>) {
  return Object.fromEntries(
    [...new Set(Object.values(statusOf))]
      .sort((a, b) => a - b)
      .map((status) => {
        const codes = Object.entries(statusOf).flatMap(([code, of]) => (of === status ? [code] : []));
        const isCapacity = status === statusOf.CAPACITY_UNAVAILABLE;
        const refusals = codes.filter((code) => code in REFUSAL_CODES);
        const results = RESULT_CODES.filter((code) => codes.includes(code));
        const schemas = [
          ...(refusals.length === 0
            ? []
            : [
                object(
                  { error: text(), code: openCodes(refusals, REFUSAL_CODES), requestId, ...(isCapacity ? { retryAfterSeconds } : {}) },
                  ["error", "code", "requestId"],
                ),
              ]),
          ...(results.length === 0 ? [] : [ref("TranslationFailed")]),
          ...(status === 500 ? [ref("Error")] : []),
        ];
        const [only, ...others] = schemas;
        const retryAfter = status === 409 || isCapacity ? { "Retry-After": { $ref: "#/components/headers/Retry-After" } } : {};
        const example = status === statusOf.DEADLINE_EXCEEDED ? EXAMPLE_TIMEOUT : undefined;
        const schema = others.length === 0 && only ? only : { anyOf: schemas };
        return [status, answer(STATUS_MEANINGS[status] ?? "", schema, retryAfter, example)];
      }),
  );
}

const serviceAccount = [{ serviceAccountKey: [] }];
const idPath = (name: string, description: string) => ({
  name,
  in: "path",
  required: true,
  description,
  schema: { type: "string", pattern: ID.source },
});

function bundleOperation(operationId: string, summary: string, parameters: Schema[]) {
  return {
    get: {
      operationId,
      summary,
      description:
        "Needs glossary:read on the content source. An account without it gets the same 404 as for a source that doesn't exist. " +
        "HEAD works too, and doesn't count as a download.",
      security: serviceAccount,
      parameters: [idPath("project", "The project's id."), idPath("source", "The content source's id."), ...parameters],
      responses: {
        200: answer("The glossaries of every locale of the content source.", ref("GlossaryBundle"), {}, EXAMPLE_BUNDLE),
        401: answer("No valid service account key or machine identity.", ref("Error")),
        404: answer("No such glossary for this account, or no such release.", ref("Error")),
        410: answer("The content source was deleted. Only accounts that could read it get this.", ref("Error")),
        500: answer("Something went wrong.", ref("Error")),
      },
    },
  };
}

/**
 * The API's OpenAPI 3.1 document. It holds nothing about an installation, so every one serves the same. A change to it
 * needs a new `API_VERSION`, and the committed `openapi.json` renewed.
 */
export function openapiDocument(statusOf: Record<TranslationRequestErrorCode | TranslationResultCode, number>) {
  const translation = translationSchemas();
  const { TranslationProblem, TranslationAnswer } = translation;
  return {
    openapi: "3.1.0",
    info: { title: "PolyStella Constellation API", version: API_VERSION, description: DESCRIPTION },
    paths: {
      "/api/v1/translate": {
        post: {
          operationId: "translate",
          summary: "Translate text, a catalog or a document",
          description:
            "Translates into every target locale in one answer, guided by the content source's published glossary. Needs translate " +
            "on the content source, for every target locale. Only an account that also has glossary:read on the source sees which " +
            "glossary entries were missed, in details.",
          security: serviceAccount,
          parameters: [
            {
              name: "Idempotency-Key",
              in: "header",
              required: false,
              description:
                "Makes a request safe to send again: while the first one's answer is kept, the same request with the same key gets " +
                "it, with replayOf, and no model is called. It is kept for replayMs after the first request finished; after that " +
                "the key runs and pays again. An answer that is too large, or finds no room within replayBytes, isn't kept: a repeat " +
                "gets ANSWER_NOT_KEPT. Use a new random key, such as a UUID, for each new request. A request that was refused, " +
                "failed completely or lost its caller keeps no answer, so it runs again.",
              schema: { type: "string", pattern: IDEMPOTENCY_KEY.source },
            },
          ],
          requestBody: { required: true, content: { "application/json": { schema: ref("TranslationRequest"), example: EXAMPLE_REQUEST } } },
          responses: {
            200: answer(
              "At least one locale has content. Some texts can still have failed: read each locale's status.",
              ref("TranslationAnswer"),
              {},
              EXAMPLE_ANSWER,
            ),
            401: answer("No valid service account key or machine identity.", ref("Error")),
            415: answer("Send the body as application/json.", ref("Error")),
            ...translationFailures(statusOf),
          },
        },
      },
      "/api/v1/glossaries/{project}/{source}": bundleOperation("getGlossaryBundle", "Get the pinned or latest release of a glossary", []),
      "/api/v1/glossaries/{project}/{source}/releases/{release}": bundleOperation(
        "getGlossaryBundleRelease",
        "Get an exact release of a glossary",
        [{ name: "release", in: "path", required: true, schema: { type: "integer", minimum: 1 } }],
      ),
      "/health": {
        get: {
          operationId: "getHealth",
          summary: "Check that the app is running",
          description: "Touches no storage. HEAD works too.",
          security: [],
          responses: { 200: answer("The process runs.", object({ status: { type: "string", const: "ok" } }, ["status"])) },
        },
      },
      "/ready": {
        get: {
          operationId: "getReadiness",
          summary: "Check that the app can serve requests",
          description: "Checks storage and settings, and calls no model. The log says what failed. HEAD works too.",
          security: [],
          responses: {
            200: answer("Ready.", object({ status: { type: "string", const: "ready" } }, ["status"])),
            503: answer("Not ready.", ref("Error")),
          },
        },
      },
    },
    components: {
      securitySchemes: { serviceAccountKey: { type: "http", scheme: "bearer" } },
      headers: {
        "X-Request-Id": { required: true, description: "The app's ID for the request.", schema: { type: "string" } },
        "Retry-After": {
          description: "Seconds to wait before sending the same request again. Only with REQUEST_IN_PROGRESS and CAPACITY_UNAVAILABLE.",
          schema: { type: "integer" },
        },
      },
      schemas: {
        ...translation,
        TranslationProblem: {
          ...TranslationProblem,
          properties: { ...(TranslationProblem?.properties as Schema), code: openCodes([...PROBLEM_CODES], PROBLEM_MEANINGS) },
        },
        TranslationAnswer: {
          ...TranslationAnswer,
          properties: { ...(TranslationAnswer?.properties as Schema), code: openCodes([...RESULT_CODES], RESULT_CODE_MEANINGS) },
        },
        TranslationFailed: { allOf: [ref("TranslationAnswer"), { required: ["error", "code"] }] },
        Error: object({ error: text("What went wrong, in words."), requestId }, ["error", "requestId"]),
        GlossaryBundle: object(bundle, ["project", "source", "release", "locales"]),
        LocaleGlossary: object(localeGlossary, ["version", "doNotTranslate", "preferredTranslations", "styleRules"]),
      },
    },
  };
}
