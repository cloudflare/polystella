import {
  ALL_LOCALES,
  ALL_SOURCES,
  type Change,
  type ContentSource,
  type DntEntry,
  type Entity,
  type GlossaryLine,
  type PublishGrant,
  type Rule,
  SHARED,
  type Scope,
  type SourceLocaleDiff,
  type Project,
  type Term,
  type Workspace,
  layersFor,
  pluralsOn,
  sameScope,
  termsOverlap,
} from "../../src/index.js";

type Projects = Record<string, Project>;

export const projectName = (projects: Projects, id: string): string => projects[id]?.name ?? id;

export const sourceName = (projects: Projects, project: string, id: string): string =>
  projects[project]?.sources.find((s) => s.id === id)?.name ?? id;

export function scopeLabel(s: Scope, projects: Projects): string {
  if (s.project === SHARED) return s.locale === ALL_LOCALES ? "Global" : `Shared · ${s.locale}`;
  const source = s.source === ALL_SOURCES ? "" : ` · ${sourceName(projects, s.project, s.source)}`;
  return `${projectName(projects, s.project)}${source} · ${s.locale === ALL_LOCALES ? "all locales" : s.locale}`;
}

export function grantLabel(g: PublishGrant, projects: Projects): string {
  // Stored grants without a valid source cover nothing, so they mustn't read like the wildcards below.
  if (typeof g.source !== "string" || g.source === ALL_SOURCES) {
    const who = g.project === "*" ? "All projects" : g.project === SHARED ? "Shared" : projectName(projects, g.project);
    return `${who} · no valid source`;
  }
  if (g.project === "*" && g.locale === "*") return "Everything";
  if (g.project === "*") return `All projects · ${g.locale === ALL_LOCALES ? "all locales" : g.locale}`;
  const where =
    g.source === "*"
      ? projectName(projects, g.project)
      : `${projectName(projects, g.project)} · ${sourceName(projects, g.project, g.source)}`;
  if (g.locale === "*") return g.project === SHARED ? "Shared, every locale" : `${where}, every locale`;
  return scopeLabel({ ...g, source: g.source === "*" ? ALL_SOURCES : g.source }, projects);
}

const flagText = (e: { ignoreCase?: true; inflections?: true }): string => {
  const flags = [...(e.ignoreCase ? ["any case"] : []), ...(e.inflections ? ["inflections"] : [])];
  return flags.length > 0 ? ` (${flags.join(", ")})` : "";
};

/** One effective glossary entry, as a publish preview lists it. */
export function glossaryLineText(line: GlossaryLine): string {
  if (line.list === "doNotTranslate") {
    return typeof line.entry === "string"
      ? `Don't translate “${line.entry}”`
      : `Don't translate “${line.entry.term}”${flagText(line.entry)}`;
  }
  if (line.list === "preferredTranslations") {
    const e = line.entry;
    return typeof e === "string" ? `“${line.source}” → “${e}”` : `“${line.source}” → “${e.translation}”${flagText(e)}`;
  }
  const { category, instruction, when } = line.entry;
  const condition = !when
    ? ""
    : "terms" in when
      ? ` (when text contains ${when.terms.join(", ")})`
      : ` (when text matches /${when.pattern}/)`;
  return `[${category}] ${instruction}${condition}`;
}

export const glossaryDiff = (d: SourceLocaleDiff): DiffLine[] => [
  ...d.removed.map((l): DiffLine => ({ sign: "-", text: glossaryLineText(l) })),
  ...d.added.map((l): DiffLine => ({ sign: "+", text: glossaryLineText(l) })),
];

const languageNames = new Intl.DisplayNames(["en"], { type: "language" });

export function languageName(tag: string): string {
  try {
    return languageNames.of(tag) ?? tag;
  } catch {
    return tag;
  }
}

/** Today's events show the time, older ones the date. */
export function formatTime(iso: string, now = new Date()): string {
  const at = new Date(iso);
  return at.toDateString() === now.toDateString()
    ? at.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
    : at.toLocaleDateString([], { day: "numeric", month: "short", year: at.getFullYear() === now.getFullYear() ? undefined : "numeric" });
}

export interface DiffLine {
  sign: "+" | "-";
  text: string;
}

export function describeRule(r: Rule): string {
  const when =
    r.send === "contains"
      ? ` (when text contains ${r.terms.join(", ")})`
      : r.send === "matches"
        ? ` (when text matches /${r.pattern}/)`
        : "";
  return `[${r.category}] ${r.instruction}${when}`;
}

export function readmeFile(s: Scope): string {
  const base = s.locale === ALL_LOCALES ? "README.md" : `README.${s.locale}.md`;
  if (s.project === SHARED) return base;
  return s.source === ALL_SOURCES ? `projects/${s.project}/${base}` : `projects/${s.project}/sources/${s.source}/${base}`;
}

// Plurals are mentioned only when they differ from the default: on for terminology, off for Do not translate.
const caseText = (e: DntEntry): string => `${e.term} (${e.matchCase ? "match case" : "any case"}${pluralsOn(e) ? ", plurals" : ""})`;
const termText = (t: Term): string => {
  const flags = [...(t.matchCase ? ["match case"] : []), ...(pluralsOn(t) ? [] : ["no plurals"])];
  return `${t.source} → ${t.translation}${flags.length > 0 ? ` (${flags.join(", ")})` : ""}`;
};
const onOff = (on: boolean): string => (on ? "on" : "off");

export const sourceLocalesText = (source: ContentSource): string =>
  source.locales === undefined ? "all project locales" : source.locales.join(", ") || "no locales";

function linesOf(e: Entity): string[] {
  if (e.kind === "rule") return [describeRule(e.value)];
  if (e.kind === "dnt") return [e.value.action === "remove" ? `“${e.value.term}” is translated here` : caseText(e.value)];
  if (e.kind === "term") return [termText(e.value)];
  if (e.kind === "readme") return e.value.body.split("\n");
  const s = e.value;
  return [
    `Name: ${s.name}`,
    `Locales: ${s.locales.join(", ") || "none"}`,
    `Shared rules: ${onOff(s.useShared.rules)}`,
    `Shared Do not translate: ${onOff(s.useShared.dnt)}`,
    `Shared Terminology: ${onOff(s.useShared.terms)}`,
    ...s.sources.map((source) => `Source ${source.id}: ${source.name} · ${sourceLocalesText(source)}`),
  ];
}

const titleOf = (e: Entity): string =>
  e.kind === "rule"
    ? e.value.category
    : e.kind === "dnt"
      ? e.value.term
      : e.kind === "term"
        ? e.value.source
        : e.kind === "readme"
          ? readmeFile(e.value.scope)
          : e.value.name;

const NOUN: Record<Entity["kind"], string> = { rule: "rule", dnt: "term", term: "term", readme: "README", project: "project" };

/** True when a lower layer has the same rule or term, so the new entity overrides it. */
function overridesLowerLayer(e: Entity, ws: Workspace): boolean {
  if (e.kind !== "rule" && e.kind !== "term") return false;
  const lower = layersFor(e.value.scope).slice(1);
  const inLower = (scope: Scope) => lower.some((l) => sameScope(l, scope));
  if (e.kind === "rule") return ws.rules.some((r) => r.ruleId === e.value.ruleId && inLower(r.scope));
  return ws.terms.some((t) => inLower(t.scope) && termsOverlap(t.source, t.matchCase, e.value.source, e.value.matchCase));
}

/** Lines only `before` has, then lines only `after` has. Good enough to show what an edit changed. */
function lineDiff(before: string[], after: string[]): DiffLine[] {
  return [
    ...before.filter((l) => !after.includes(l)).map((text): DiffLine => ({ sign: "-", text })),
    ...after.filter((l) => !before.includes(l)).map((text): DiffLine => ({ sign: "+", text })),
  ];
}

export interface ChangeSummary {
  kind: string;
  title: string;
  diff: DiffLine[];
}

/** How a pending change reads in lists. `ws` is the draft view, used to spot overrides. */
export function describeChange(change: Change, ws: Workspace): ChangeSummary {
  const subject = change.after ?? change.before;
  if (!subject) return { kind: "Change", title: change.ref, diff: [] };
  const diff = lineDiff(change.before ? linesOf(change.before) : [], change.after ? linesOf(change.after) : []);
  // A removal takes an inherited term off Do not translate, so the term gets translated on this layer.
  if (subject.kind === "dnt" && subject.value.action === "remove") {
    return change.after
      ? { kind: change.before ? "Edited removal" : "New removal", title: `Translate “${subject.value.term}” here`, diff }
      : { kind: "Removed removal", title: `Keep “${subject.value.term}” untranslated again`, diff };
  }
  if (subject.kind === "project" && change.before && change.after) return { kind: "Project setting", title: subject.value.name, diff };
  const noun = NOUN[subject.kind];
  const kind = !change.before
    ? overridesLowerLayer(subject, ws)
      ? "New override"
      : `New ${noun}`
    : change.after
      ? `Edited ${noun}`
      : `Removed ${noun}`;
  return { kind, title: titleOf(subject), diff };
}
