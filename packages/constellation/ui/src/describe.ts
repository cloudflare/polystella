import { type GlossaryEntryFlags, entryFlag } from "@cloudflare/polystella-core";
import {
  ALL_LOCALES,
  ALL_SOURCES,
  type BulkOff,
  type Change,
  type ContentFormat,
  type ContentSource,
  type Entity,
  type GlossaryLine,
  type InflectionRules,
  type ListKind,
  type Marker,
  type MessageSyntax,
  type OffReason,
  type PublishGrant,
  type Rule,
  SHARED,
  type Scope,
  type SourceLocaleDiff,
  type Project,
  type Term,
  type Version,
  type Workspace,
  entryKey,
  hasFrontMatter,
  ignoresCase,
  layersFor,
  sameScope,
  serviceAccountLabel,
  serviceAccountRef,
  termsOverlap,
  translationsOf,
} from "../../src/index.js";
import type { EntriesNow } from "../../src/server/handler.js";
import type { ConstellationState } from "../../src/server/index.js";
import { builtInRules } from "./inflections";

type Projects = Record<string, Project>;

/** A person's name, or a service account's label, for whoever `by` names. */
export const personName = (s: Pick<ConstellationState, "people" | "serviceAccounts">, by: string): string => {
  const account = s.serviceAccounts.find((a) => serviceAccountRef(a.id) === by);
  return account ? serviceAccountLabel(account) : (s.people.find((p) => p.email === by)?.name ?? by);
};

export const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? "" : "s"}`;

/** "415.2 MB of 500 MB", or only the first without a maximum. */
export function databaseText({ usedBytes, maxBytes }: { usedBytes: number; maxBytes: number | null }): string {
  const size = (bytes: number): string => {
    // From here on, MB would round to 1000.
    const [value, unit] = bytes < 999.95e6 ? [bytes / 1e6, "MB"] : [bytes / 1e9, "GB"];
    return `${Math.max(0.1, Math.round(value * 10) / 10)} ${unit}`;
  };
  return maxBytes === null ? size(usedBytes) : `${size(usedBytes)} of ${size(maxBytes)}`;
}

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

/** A matching flag that differs from its default: `label` for icons and badges, `text` for lines of text. */
export interface DifferingFlag {
  flag: keyof GlossaryEntryFlags;
  label: string;
  text: string;
}

/** The matching flags that differ from PolyStella's defaults: `warnOnly` follows `inflections` unless set. */
export function differingFlags(e: GlossaryEntryFlags): DifferingFlag[] {
  const inflections = entryFlag(e, "inflections");
  const warnOnly = entryFlag(e, "warnOnly");
  return [
    ...(entryFlag(e, "ignoreCase")
      ? [{ flag: "ignoreCase" as const, label: "Ignores capitalisation", text: "ignore capitalisation" }]
      : []),
    ...(inflections ? [{ flag: "inflections" as const, label: "Matches other forms", text: "other forms" }] : []),
    ...(warnOnly !== inflections
      ? [
          warnOnly
            ? { flag: "warnOnly" as const, label: "Warns instead of retrying", text: "warn only" }
            : { flag: "warnOnly" as const, label: "Retries instead of warning", text: "retries" },
        ]
      : []),
  ];
}

/** The matching flags that differ from the defaults, in the words the editor uses. */
function flagsText(e: GlossaryEntryFlags): string {
  const flags = differingFlags(e).map((f) => f.text);
  return flags.length > 0 ? ` (${flags.join(", ")})` : "";
}

/** One effective glossary entry, as a publish preview lists it. */
export function glossaryLineText(line: GlossaryLine): string {
  if (line.list === "doNotTranslate") {
    return typeof line.entry === "string"
      ? `Don't translate “${line.entry}”`
      : `Don't translate “${line.entry.term}”${flagsText(line.entry)}`;
  }
  if (line.list === "preferredTranslations") {
    const e = line.entry;
    if (typeof e === "string") return `“${line.source}” → “${e}”`;
    const translations = typeof e.translation === "string" ? [e.translation] : e.translation;
    return `“${line.source}” → “${translations.join(" / ")}”${flagsText(e)}`;
  }
  if (line.list === "inflectionRules") {
    const { language } = line.rule;
    const name = `${languageName(language)} (${language})`;
    if ("suffix" in line.rule) {
      const [ending, replacement] = line.rule.suffix;
      return `${name} suffix rule: ${ending === "" ? "add" : `${ending} →`} ${replacement}`;
    }
    return `${name} whole-word rule: ${line.rule.words.join(", ")}`;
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

const termText = (t: Term): string => `${t.source} → ${translationsOf(t).join(" / ")}${flagsText(t)}`;
const onOff = (on: boolean): string => (on ? "on" : "off");

export const sourceLocalesText = (source: ContentSource): string =>
  source.locales === undefined ? "all project locales" : source.locales.join(", ") || "no locales";

export const FORMAT_LABEL: Record<ContentFormat, string> = {
  text: "Plain text",
  catalog: "Translation catalog",
  json: "JSON document",
  yaml: "YAML",
  toml: "TOML",
  markdown: "Markdown",
  mdx: "MDX",
};

export const SYNTAX_LABEL: Record<MessageSyntax, string> = { polystella: "PolyStella, like {{name}}", icu: "ICU, like {name}" };

/** The content settings a source sets itself, on its row: "fr-FR, JSON document". */
export const contentSummary = (s: ContentSource): string =>
  [s.sourceLocale, s.format && FORMAT_LABEL[s.format]].filter(Boolean).join(", ") || "Content settings";

/** The content settings a source sets itself, one per line, with a line per field so a diff shows only what changed. */
const contentSettingsText = (s: ContentSource): string[] => [
  ...(s.sourceLocale ? [`source locale: ${s.sourceLocale}`] : []),
  ...(s.format ? [`format: ${FORMAT_LABEL[s.format]}`] : []),
  ...(s.fields ?? []).map((field) => `${hasFrontMatter(s.format) ? "front matter field" : "field"}: ${field}`),
  ...(s.messageSyntax ? [`message syntax: ${SYNTAX_LABEL[s.messageSyntax]}`] : []),
];

/** One line per rule matching uses, built-in ones for unset lists, so a diff shows what changes like the publish preview. */
export function inflectionLines(r: InflectionRules): string[] {
  const builtIn = builtInRules(r.language);
  return [
    ...(r.suffixes ?? builtIn.suffixes ?? []).map(
      ([ending, replacement]) => `Suffix rule: ${ending === "" ? "add" : `${ending} →`} ${replacement}`,
    ),
    ...(r.words ?? builtIn.words ?? []).map((group) => `Whole-word rule: ${group.join(", ")}`),
  ];
}

export function linesOf(e: Entity): string[] {
  if (e.kind === "rule") return [describeRule(e.value)];
  if (e.kind === "dnt") return [`${e.value.term}${flagsText(e.value)}`];
  if (e.kind === "term") return [termText(e.value)];
  if (e.kind === "marker") return [`Turned ${e.value.state} here`];
  if (e.kind === "readme") return e.value.body.split("\n");
  if (e.kind === "inflection") return inflectionLines(e.value);
  const s = e.value;
  return [
    `Name: ${s.name}`,
    `Locales: ${s.locales.join(", ") || "none"}`,
    `Source locale: ${s.sourceLocale ?? "not set"}`,
    `Shared rules: ${onOff(s.useShared.rules)}`,
    `Shared Do not translate: ${onOff(s.useShared.dnt)}`,
    `Shared preferred translations: ${onOff(s.useShared.terms)}`,
    ...s.sources.flatMap((source) => [
      `Source ${source.id}: ${source.name} · ${sourceLocalesText(source)}`,
      ...contentSettingsText(source).map((line) => `Source ${source.id}, ${line}`),
    ]),
  ];
}

export const titleOf = (e: Entity): string =>
  e.kind === "rule"
    ? e.value.category
    : e.kind === "dnt"
      ? e.value.term
      : e.kind === "term"
        ? e.value.source
        : e.kind === "readme"
          ? readmeFile(e.value.scope)
          : e.kind === "marker"
            ? e.value.key
            : e.kind === "inflection"
              ? languageName(e.value.language)
              : e.value.name;

const NOUN: Record<Entity["kind"], string> = {
  rule: "rule",
  dnt: "term",
  term: "term",
  readme: "README",
  project: "project",
  marker: "marker",
  inflection: "inflection rules",
};

const LIST_NAME: Record<ListKind, string> = { rules: "Rule", dnt: "Do not translate", terms: "Preferred translation" };

/** What a row can do in `view`: reset this layer's marker, or turn an inherited entry off or on. Own versions have their own buttons. */
export type EntryStateAction = { kind: "reset"; marker: Marker } | { kind: "off" | "on" };

export function entryStateAction(
  row: { entry: Version; markers: Marker[]; offBy?: OffReason | undefined },
  view: Scope,
): EntryStateAction | null {
  if (sameScope(row.entry.scope, view)) return null;
  const here = row.markers.find((m) => sameScope(m.scope, view));
  if (here) return { kind: "reset", marker: here };
  return { kind: row.offBy ? "on" : "off" };
}

/** The ref of what `view`'s layer holds for a row, which is what a review flag names: its own version, or its marker. */
export function refHere(kind: "rule" | "term" | "dnt", row: { entry: Version; markers: Marker[] }, view: Scope): string | undefined {
  if (sameScope(row.entry.scope, view)) return `${kind}:${row.entry.id}`;
  const here = row.markers.find((m) => sameScope(m.scope, view));
  return here && `marker:${here.id}`;
}

/** A marker that turns `entry` on or off in `view`, linked by its rule id, or by its text and Ignore capitalisation. */
export const markerFor = (id: string, list: ListKind, entry: Version, view: Scope, state: Marker["state"]): Marker => ({
  id,
  scope: view,
  list,
  key: entryKey(entry),
  ignoreCase: "ruleId" in entry || !ignoresCase(entry) ? undefined : true,
  state,
});

/** Why a setting turns an entry off. */
export const SETTING_OFF: Record<keyof BulkOff, string> = {
  useShared: "this project doesn't use the shared list",
  sourceLocale: "written for the project's source locale",
};

export const offText = (offBy: OffReason, projects: Projects): string =>
  typeof offBy === "string" ? `Off: ${SETTING_OFF[offBy]}` : `Turned off in ${scopeLabel(offBy.scope, projects)}`;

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
  // Without stored rules a language uses PolyStella's built-in ones, so adding or removing rules diffs against those.
  const absent = subject.kind === "inflection" ? inflectionLines({ ...subject.value, suffixes: undefined, words: undefined }) : [];
  const diff = lineDiff(change.before ? linesOf(change.before) : absent, change.after ? linesOf(change.after) : absent);
  if (subject.kind === "marker") {
    const m = subject.value;
    // Rule markers link by id, so they read better under the rule's name.
    const name = m.list === "rules" ? (ws.rules.find((r) => r.ruleId === m.key)?.category ?? m.key) : m.key;
    return { kind: change.after ? `Turned ${m.state}` : "Reset", title: `${LIST_NAME[m.list]}: ${name}`, diff };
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

/** Who changed the entry `ref` while someone was editing it, and what it says now: null when it is deleted. */
export function otherText(
  s: Pick<ConstellationState, "people" | "serviceAccounts" | "me">,
  ref: string,
  now: EntriesNow,
): { who: string; text: Entity | null } {
  const draft = now.drafts.find((d) => d.ref === ref);
  if (draft) {
    const did = draft.after ? "changed" : "deleted";
    const who = draft.by === s.me.email ? `You ${did} this in another tab.` : `${personName(s, draft.by)} ${did} this.`;
    return { who, text: draft.after };
  }
  const published = now.gone.find((g) => g.ref === ref)?.published ?? null;
  return {
    who: published
      ? "It has no draft any more. This is what's published."
      : "Its draft was discarded or deleted, and nothing is published.",
    text: published,
  };
}
