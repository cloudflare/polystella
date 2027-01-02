// `import { z }` would keep all of zod in the Worker, three times the size of what this schema uses.
import * as z from "zod";
import { CONTENT_FORMATS, MAX_FIELDS, MESSAGE_SYNTAXES } from "../model.js";
import { canonicalLocale } from "../server/parse.js";

export type TranslationRequestErrorCode =
  | "INVALID_REQUEST"
  | "UNKNOWN_OPTION"
  | "SOURCE_NOT_AVAILABLE"
  | "TARGET_NOT_AVAILABLE"
  | "MODEL_NOT_AVAILABLE"
  | "SOURCE_LOCALE_REQUIRED"
  | "SAME_LOCALE"
  | "FORMAT_REQUIRED"
  | "OPTION_NOT_ALLOWED"
  | "INVALID_FIELDS"
  | "FIELDS_REQUIRED"
  | "INVALID_HINTS"
  | "INVALID_CONTENT"
  | "NOTHING_TO_TRANSLATE"
  | "REQUEST_TOO_LARGE"
  | "SEGMENT_TOO_LARGE"
  | "TRANSLATION_OFF"
  | "MODEL_SETTINGS_INVALID"
  | "GLOSSARY_UNAVAILABLE"
  | "REQUEST_IN_PROGRESS"
  | "IDEMPOTENCY_KEY_REUSED"
  | "ANSWER_NOT_KEPT"
  | "DEADLINE_EXCEEDED"
  | "CAPACITY_UNAVAILABLE"
  | "CANCELLED";

/**
 * Why a translation request was refused. The message may reach a caller's logs, so it never quotes the content. `cause` is
 * for the operator's log only, and holds no content or glossary text either.
 */
export class TranslationRequestError extends Error {
  /** When the same request can be sent again, for one that only came too early. */
  readonly retryAfterSeconds: number | undefined;

  constructor(
    readonly code: TranslationRequestErrorCode,
    message: string,
    options?: ErrorOptions & { retryAfterSeconds?: number },
  ) {
    super(message, options);
    this.name = "TranslationRequestError";
    this.retryAfterSeconds = options?.retryAfterSeconds;
  }
}

const MAX_LISTED = 10;

/** A caller's text cut short for an error message: it may be content sent in the wrong place. */
export const cut = (text: string, max = 60): string =>
  text.length > max ? `${text.slice(0, max).replace(/[\uD800-\uDBFF]$/, "")}…` : text;

export const listed = (names: string[]): string =>
  names
    .slice(0, MAX_LISTED)
    .map((name) => cut(name))
    .join(", ") + (names.length > MAX_LISTED ? ` and ${names.length - MAX_LISTED} more` : "");

/**
 * In characters. Both go in every prompt. Core counts four characters as a token in every language, so together they take
 * about 1,650 of the 8,000 it allows. Chinese or Japanese really takes several times that, which Core doesn't see.
 */
export const MAX_DOCUMENT_CONTEXT = 4000;
export const MAX_INSTRUCTIONS = 2000;

/** What a caller may send. The descriptions are written for the readers of the API's OpenAPI document. */
export const translationRequestSchema = z.strictObject({
  content: z
    .unknown()
    .describe(
      "What to translate. text, markdown, mdx, yaml and toml take a string. json takes an object or a list, not JSON written as text. " +
        "catalog takes an object of messages, flat or in nested groups; every key is a message or a group, i18n_group_title too. " +
        "Two messages can't share one dotted key, such as a.b and b inside a. Blank texts are returned as they are. " +
        "In markdown and mdx, code, HTML blocks and component attributes stay as they are. " +
        "yaml and toml, and a front matter block with a translated field, are written anew: the values stay, comments and layout don't. " +
        "In json, send a whole number above 9007199254740991 as a string, because a JSON number that large can change.",
    )
    // For the OpenAPI document only: the format's reader is what checks it.
    .meta({ type: ["string", "object", "array"] }),
  targetLocales: z
    .array(z.string())
    .min(1)
    .describe("The different locales to translate into, such as pt-PT. If one isn't available, the whole request is refused."),
  project: z
    .string()
    .optional()
    .describe("The id of the project the content belongs to. Needed when the service account may translate in several projects."),
  source: z
    .string()
    .optional()
    .describe("The id of the content source in that project. Unset uses the only one the service account may translate, or else default."),
  sourceLocale: z
    .string()
    .optional()
    .describe("The locale the content is written in. Unset uses the content source's own, or else the project's. It is never detected."),
  format: z
    .enum(CONTENT_FORMATS)
    .optional()
    .describe("What the content is. Unset uses the content source's format, or else text when the content is a string."),
  fields: z
    .array(z.string())
    .optional()
    .describe(
      `The property paths to translate, such as products.*.name, or ** for every text; at most ${MAX_FIELDS}. They replace the content source's own for this request. ` +
        "json, yaml and toml need them from one of the two; in markdown and mdx they pick top-level front matter fields. " +
        "A path the content doesn't have is skipped, and so is a number, true, false or null. " +
        "In json, yaml and toml a path that ends in a name or a position and finds a list or an object is refused: add .** for every text in it. " +
        "A front matter field takes a text or a list of texts.",
    ),
  context: z
    .strictObject({
      document: z
        .string()
        .max(MAX_DOCUMENT_CONTEXT)
        .optional()
        .describe(
          "A note about the whole content, such as what it is and who reads it. Never translated or returned. " +
            "The limit counts UTF-16 units, so an emoji takes two or more.",
        ),
      hints: z
        .record(z.string(), z.string())
        .optional()
        .describe(
          "Notes that explain what single texts mean, never translated or returned. Each is named by a catalog key, or by the path of one " +
            "selected text such as products[0].name or a front matter field; paths can't have wildcards. A hint for a text that isn't there is refused.",
        ),
    })
    .optional()
    .describe("What helps the model to choose the right words."),
  instructions: z
    .string()
    .max(MAX_INSTRUCTIONS)
    .optional()
    .describe(
      "How to translate this one request, such as: Use an informal tone. They win over the project's style rules, and never over " +
        "placeholders, preferred translations or terms that must not be translated. The limit counts UTF-16 units.",
    ),
  model: z
    .strictObject({
      id: z
        .string()
        .optional()
        .describe(
          "A model that the model settings allow for every target locale, or the request is refused. It runs alone unless fallback is true.",
        ),
      fallback: z
        .boolean()
        .optional()
        .describe(
          "With id, true lets the saved chain take over when that model fails. Without id, false uses only the chain's first model.",
        ),
      maxTokens: z.number().optional().describe("The most output tokens for one call."),
      temperature: z.number().nullable().optional().describe("The sampling temperature. null sends none, so the model uses its own."),
      timeouts: z
        .strictObject({
          timeoutMs: z.number().optional().describe("For the whole reply."),
          firstTokenTimeoutMs: z.number().optional().describe("Until the first token."),
          idleTimeoutMs: z.number().optional().describe("Between two tokens."),
        })
        .optional()
        .describe("How long one call may take, in milliseconds."),
    })
    .optional()
    .describe(
      "Replaces the saved model settings for this request. A number outside the installation's limits is refused with the accepted range.",
    ),
  messageSyntax: z.enum(MESSAGE_SYNTAXES).optional().describe("How a catalog's messages write placeholders. Only for the catalog format."),
  cache: z
    .enum(["default", "bypass"])
    .default("default")
    .describe(
      "bypass asks for a fresh translation and leaves the stored one as it is. Nothing is cached yet, so both translate afresh, " +
        "except for a repeated Idempotency-Key.",
    ),
});

export type TranslationRequest = z.infer<typeof translationRequestSchema>;

const invalid = (message: string): never => {
  throw new TranslationRequestError("INVALID_REQUEST", message);
};

const issuePath = (path: PropertyKey[]): string =>
  path.map((part, i) => (typeof part === "number" ? `[${part}]` : `${i === 0 ? "" : "."}${cut(String(part))}`)).join("") || "request";

const localeTag = (value: string, at: string): string => canonicalLocale(value) ?? invalid(`${at} must be a locale tag like pt-PT`);

export const IDEMPOTENCY_KEY = /^[\x21-\x7E]{1,255}$/;

/**
 * The request's `Idempotency-Key`, or undefined when it has none. An empty one is refused, because its sender counts on it, and
 * so is a space, which stands between two keys sent at once.
 */
export function idempotencyKey(header: string | null): string | undefined {
  if (header === null) return undefined;
  return IDEMPOTENCY_KEY.test(header)
    ? header
    : invalid("Idempotency-Key must be 1 to 255 ASCII letters, digits or punctuation marks, without spaces");
}

function checkShape(body: unknown) {
  try {
    // Workers forbid building code at run time, which zod otherwise does for speed.
    return translationRequestSchema.safeParse(body, { jitless: true });
  } catch (error) {
    // zod collects every problem before it answers, and overflows the stack on a list with too many.
    if (error instanceof RangeError) return invalid("The request has too many problems to name one");
    throw error;
  }
}

/** Reads a request on its own, so nothing here can reveal what exists. Locales come back in canonical form. */
export function parseTranslationRequest(body: unknown): TranslationRequest {
  const parsed = checkShape(body);
  if (!parsed.success) {
    const { issues } = parsed.error;
    const unknown = issues.find((issue) => issue.code === "unrecognized_keys");
    if (unknown) throw new TranslationRequestError("UNKNOWN_OPTION", `Unknown options: ${listed(unknown.keys)}`);
    const [first] = issues;
    return invalid(first ? `${issuePath(first.path)}: ${first.message}` : "The request is not valid");
  }
  const request = parsed.data;
  // zod checks every hint but one for `__proto__`, which it leaves out without a word. So the caller's own object goes on.
  const hints = (body as TranslationRequest).context?.hints;
  if (request.context && hints) {
    const proto: unknown = Object.getOwnPropertyDescriptor(hints, "__proto__")?.value;
    if (proto !== undefined && typeof proto !== "string") invalid("context.hints.__proto__: Invalid input: expected string");
    request.context.hints = hints;
  }
  const targetLocales = request.targetLocales.map((tag, i) => localeTag(tag, `targetLocales[${i}]`));
  const seen = new Set<string>();
  for (const tag of targetLocales) {
    if (seen.has(tag)) invalid(`targetLocales lists ${tag} twice`);
    seen.add(tag);
  }
  return {
    ...request,
    targetLocales,
    sourceLocale: request.sourceLocale === undefined ? undefined : localeTag(request.sourceLocale, "sourceLocale"),
  };
}
