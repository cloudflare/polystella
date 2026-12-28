import {
  type ContentFormat,
  type ContentSource,
  FIELD_FORMATS,
  MAX_FIELDS,
  type MessageSyntax,
  type Project,
  type Workspace,
  hasOtherLanguage,
  languageOf,
  sourceLocaleOf,
} from "../../src/index.js";
import { TOO_MANY_FIELDS, canonicalLocale, fieldProblem } from "../../src/server/parse.js";
import { plural } from "./describe";

/** A content source as its row edits it. Text for a setting the format can't use is kept, so switching back restores it. */
export interface SourceForm {
  name: string;
  locales: string[] | undefined;
  /** Empty uses the project's. */
  sourceLocale: string;
  format: ContentFormat | undefined;
  /** One key path per line. */
  fields: string;
  messageSyntax: MessageSyntax | undefined;
}

export const sourceForm = (s: ContentSource): SourceForm => ({
  name: s.name,
  locales: s.locales,
  sourceLocale: s.sourceLocale ?? "",
  format: s.format,
  fields: (s.fields ?? []).join("\n"),
  messageSyntax: s.messageSyntax,
});

export const takesFields = (format: ContentFormat | undefined): boolean => format !== undefined && FIELD_FORMATS.includes(format);

export interface SourceFormErrors {
  sourceLocale?: string;
  fields?: string;
}

/** The source to save, in the key order the server writes, or why each setting can't be saved. */
export function sourceFromForm(id: string, form: SourceForm): { source: ContentSource } | { errors: SourceFormErrors } {
  const errors: SourceFormErrors = {};
  const tag = form.sourceLocale.trim();
  const sourceLocale = tag === "" ? undefined : canonicalLocale(tag);
  if (sourceLocale === null) errors.sourceLocale = `“${tag}” isn't a locale tag like en-US.`;
  const lines = takesFields(form.format) ? form.fields.split("\n").map((line) => line.trim()) : [];
  for (const [i, line] of lines.entries()) {
    const problem = line === "" ? null : fieldProblem(line, form.format);
    if (problem) errors.fields ??= `Line ${i + 1}: ${problem}`;
  }
  const fields = [...new Set(lines.filter(Boolean))];
  if (fields.length > MAX_FIELDS) errors.fields ??= `${TOO_MANY_FIELDS}.`;
  if (Object.keys(errors).length > 0) return { errors };
  return {
    source: {
      id,
      name: form.name.trim(),
      locales: form.locales,
      sourceLocale: sourceLocale ?? undefined,
      format: form.format,
      fields: fields.length > 0 ? fields : undefined,
      messageSyntax: form.format === "catalog" ? form.messageSyntax : undefined,
    },
  };
}

/** What saving `next` does to preferred translations when it changes the language the source is written in, one line each. */
export function sourceLocaleEffects(ws: Workspace, project: Project, next: ContentSource): string[] {
  const after = { ...project, sources: project.sources.map((s) => (s.id === next.id ? next : s)) };
  if (languageOf(sourceLocaleOf(project, next.id)) === languageOf(sourceLocaleOf(after, next.id))) return [];
  const own = ws.terms.filter((t) => t.scope.project === project.id && t.scope.source === next.id).length;
  const [was, is] = [hasOtherLanguage(project, next.id), hasOtherLanguage(after, next.id)];
  return [
    ...(is && !was ? [`Inherited preferred translations turn off here: they're written for ${project.sourceLocale}.`] : []),
    ...(was && !is ? ["Inherited preferred translations apply here again."] : []),
    ...(own > 0
      ? [
          `Check the ${plural(own, "preferred translation")} added in this source: text in ${sourceLocaleOf(after, next.id)} uses them from now on.`,
        ]
      : []),
  ];
}

/** Why a source's view shows inherited preferred translations as off, or null when it doesn't. */
export const otherLanguageNote = (project: Project | undefined, source: string): string | null =>
  project && hasOtherLanguage(project, source)
    ? `This source is written in ${sourceLocaleOf(project, source)}, so inherited preferred translations, written for ${project.sourceLocale}, are off here. You can turn single ones back on.`
    : null;
