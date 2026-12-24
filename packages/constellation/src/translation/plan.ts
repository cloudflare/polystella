import {
  type ContentFormat,
  FIELD_FORMATS,
  MAX_FIELDS,
  type RetiredSource,
  type ServiceAccount,
  type Workspace,
  accountCan,
  hasFrontMatter,
  requestLocales,
  resolveSource,
  sourceLocaleOf,
} from "../model.js";
import { TOO_MANY_FIELDS, fieldProblem } from "../server/parse.js";
import { type ReadContent, readContent } from "./content.js";
import { type TranslationLimits, checkLimit } from "./limits.js";
import {
  type TranslationRequest,
  TranslationRequestError,
  type TranslationRequestErrorCode,
  cut,
  listed,
  parseTranslationRequest,
} from "./request.js";

/** Everything a translation needs to know about its request, checked and ready for the first AI call. */
export interface TranslationPlan {
  project: string;
  /** The content source's id. */
  source: string;
  sourceLocale: string;
  /** Canonical and all different; results are keyed by them. */
  targetLocales: string[];
  cache: TranslationRequest["cache"];
  content: ReadContent;
}

const refuse = (code: TranslationRequestErrorCode, message: string): never => {
  throw new TranslationRequestError(code, message);
};

const refuseSource = (): never =>
  refuse("SOURCE_NOT_AVAILABLE", "Name a project and a content source that this service account may translate");

/** A longer path may be content sent in the wrong place, and explaining it would repeat parts of it. */
const MAX_EXPLAINED_FIELD = 60;

/**
 * Checks a whole request or throws a `TranslationRequestError`. The order matters: what the caller sent, then what the
 * account may use, and only then checks whose answers depend on stored settings, so a refusal reveals nothing.
 */
export function planTranslation(
  body: unknown,
  {
    account,
    workspace,
    retired,
    limits,
  }: {
    account: ServiceAccount;
    workspace: Pick<Workspace, "projects">;
    retired: RetiredSource[];
    limits: TranslationLimits;
  },
): TranslationPlan {
  const request = parseTranslationRequest(body);
  const locales = request.targetLocales.length;
  checkLimit(limits, "locales", locales, "target locales", "Send fewer target locales");
  if ((request.fields?.length ?? 0) > MAX_FIELDS) refuse("REQUEST_TOO_LARGE", `fields: ${TOO_MANY_FIELDS}`);

  const resolved = resolveSource(account, "translate", request, workspace, retired);
  const project = resolved && workspace.projects[resolved.project];
  const source = project?.sources.find((s) => s.id === resolved?.source);
  if (!project || !source) return refuseSource();

  const defaultSourceLocale = sourceLocaleOf(project, source.id);
  const usable = requestLocales(project, source.id).filter((locale) =>
    accountCan(account, "translate", { project: project.id, source: source.id, locale }, retired),
  );
  // A grant can reach a source without covering a locale it uses; another answer would reveal that the source exists.
  if (usable.length === 0) return refuseSource();
  const unavailable = request.targetLocales.filter((locale) => !usable.includes(locale));
  if (unavailable.length > 0)
    refuse("TARGET_NOT_AVAILABLE", `This service account can't translate this content source into ${listed(unavailable)}`);

  const sourceLocale =
    request.sourceLocale ?? defaultSourceLocale ?? refuse("SOURCE_LOCALE_REQUIRED", "Set sourceLocale: this project has no source locale");
  if (request.targetLocales.includes(sourceLocale))
    refuse("SAME_LOCALE", `targetLocales can't include ${sourceLocale}, the locale the content is written in`);

  const format =
    request.format ??
    source.format ??
    (typeof request.content === "string" ? "text" : refuse("FORMAT_REQUIRED", "Set format: content that isn't a string needs one"));
  // Saved fields and message syntax describe the saved format only.
  const saved = source.format === format ? source : undefined;
  if (request.messageSyntax !== undefined && format !== "catalog")
    refuse("OPTION_NOT_ALLOWED", `messageSyntax is only for the catalog format, and this content is ${format}`);

  if (request.context?.hints !== undefined && format === "text")
    refuse("OPTION_NOT_ALLOWED", "context.hints can't be used with the text format, whose paragraphs have no names");

  const content = readContent(format, request.content, {
    fields: selection(format, request.fields, saved?.fields),
    messageSyntax: request.messageSyntax ?? saved?.messageSyntax ?? "polystella",
    hints: request.context?.hints ?? {},
    limits,
  });
  const { texts } = content;
  checkLimit(limits, "translations", texts.length * locales, `translations (${texts.length} texts, ${locales} target locales)`);
  if (format !== "catalog") {
    const bytes = new TextEncoder().encode(texts.map(({ text }) => text).join("")).length;
    checkLimit(limits, "documentBytes", bytes * locales, `bytes of text to translate (${bytes} bytes, ${locales} target locales)`);
  }
  return {
    project: project.id,
    source: source.id,
    sourceLocale,
    targetLocales: request.targetLocales,
    cache: request.cache,
    content,
  };
}

function selection(format: ContentFormat, requested: string[] | undefined, saved: string[] | undefined): string[] {
  if (!FIELD_FORMATS.includes(format)) {
    if (requested !== undefined) refuse("OPTION_NOT_ALLOWED", `fields can't be used with the ${format} format`);
    return [];
  }
  const fields = requested ?? saved ?? [];
  // Only a source saved before there was a limit can have more.
  if (fields.length > MAX_FIELDS)
    refuse(
      "INVALID_FIELDS",
      `This content source is saved with more than ${MAX_FIELDS} fields. Take some out in its settings, or send fields with the request`,
    );
  for (const [i, field] of fields.entries()) {
    const problem = fieldProblem(field, format);
    const reason = field.length > MAX_EXPLAINED_FIELD ? `"${cut(field)}" isn't a property path this format can use` : problem;
    if (problem !== null) refuse("INVALID_FIELDS", `fields[${i}]: ${reason}`);
  }
  if (fields.length === 0 && !hasFrontMatter(format))
    refuse(
      "FIELDS_REQUIRED",
      `Set fields to the property paths to translate, or ["**"] for every text: ${format} content needs a selection`,
    );
  return fields;
}
