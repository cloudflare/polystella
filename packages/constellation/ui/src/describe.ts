import { entryFlag } from "@cloudflare/polystella-core";
import {
  ALL_LOCALES,
  ALL_SOURCES,
  type Change,
  type ContentSource,
  type DntEntry,
  type Entity,
  type PublishGrant,
  type Rule,
  SHARED,
  type Scope,
  type Project,
  type Term,
  type Workspace,
  ignoresCase,
  layersFor,
  sameScope,
  termsOverlap,
  translationsOf,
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
  if (g.project === "*" && g.locale === "*") return "Everything";
  if (g.project === "*") return `All projects · ${g.locale === ALL_LOCALES ? "all locales" : g.locale}`;
  if (g.locale === "*") return g.project === SHARED ? "Shared, every locale" : `${projectName(projects, g.project)}, every locale`;
  return scopeLabel({ ...g, source: ALL_SOURCES }, projects);
}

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

/** The matching flags that differ from the defaults, in the words the editor uses. */
function flagsText(e: DntEntry | Term): string {
  const inflections = entryFlag(e, "inflections");
  const warnOnly = entryFlag(e, "warnOnly");
  const flags = [
    ...(entryFlag(e, "ignoreCase") ? ["ignore capitalisation"] : []),
    ...(inflections ? ["other forms"] : []),
    ...(warnOnly !== inflections ? [warnOnly ? "warn only" : "retries"] : []),
  ];
  return flags.length > 0 ? ` (${flags.join(", ")})` : "";
}
const termText = (t: Term): string => `${t.source} → ${translationsOf(t).join(" / ")}${flagsText(t)}`;
const onOff = (on: boolean): string => (on ? "on" : "off");

export const sourceLocalesText = (source: ContentSource): string =>
  source.locales === undefined ? "all project locales" : source.locales.join(", ") || "no locales";

function linesOf(e: Entity): string[] {
  if (e.kind === "rule") return [describeRule(e.value)];
  if (e.kind === "dnt")
    return [e.value.action === "remove" ? `“${e.value.term}” is translated here` : `${e.value.term}${flagsText(e.value)}`];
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
  return ws.terms.some((t) => inLower(t.scope) && termsOverlap(t.source, ignoresCase(t), e.value.source, ignoresCase(e.value)));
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
