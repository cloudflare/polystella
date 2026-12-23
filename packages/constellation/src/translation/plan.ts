import {
  type ContentFormat,
  FIELD_FORMATS,
  type RetiredSource,
  type ServiceAccount,
  type Workspace,
  accountCan,
  hasFrontMatter,
  requestLocales,
  resolveSource,
  sourceLocaleOf,
} from "../model.js";
import { fieldProblem } from "../server/parse.js";
import { type ReadContent, readContent } from "./content.js";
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
    formats,
  }: {
    account: ServiceAccount;
    workspace: Pick<Workspace, "projects">;
    retired: RetiredSource[];
    /** The formats that can be translated; content in another one is refused before it is parsed. Unset allows all. */
    formats?: readonly ContentFormat[] | undefined;
  },
): TranslationPlan {
  const request = parseTranslationRequest(body);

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
  if (formats && !formats.includes(format))
    refuse("FORMAT_NOT_SUPPORTED", `The ${format} format can't be translated yet. Use ${listed([...formats])}`);
  // Saved fields and message syntax describe the saved format only.
  const saved = source.format === format ? source : undefined;
  if (request.messageSyntax !== undefined && format !== "catalog")
    refuse("OPTION_NOT_ALLOWED", `messageSyntax is only for the catalog format, and this content is ${format}`);

  return {
    project: project.id,
    source: source.id,
    sourceLocale,
    targetLocales: request.targetLocales,
    cache: request.cache,
    content: readContent(format, request.content, {
      fields: selection(format, request.fields, saved?.fields),
      messageSyntax: request.messageSyntax ?? saved?.messageSyntax ?? "polystella",
    }),
  };
}

function selection(format: ContentFormat, requested: string[] | undefined, saved: string[] | undefined): string[] {
  if (!FIELD_FORMATS.includes(format)) {
    if (requested !== undefined) refuse("OPTION_NOT_ALLOWED", `fields can't be used with the ${format} format`);
    return [];
  }
  const fields = requested ?? saved ?? [];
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
