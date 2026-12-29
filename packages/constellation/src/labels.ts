import { type Change, type Entity, entityScope } from "./changes.js";
import { ignoresCase, termsOverlap } from "./merge.js";
import {
  ALL_LOCALES,
  ALL_SOURCES,
  type ListKind,
  type Marker,
  type Person,
  type Project,
  type PublishGrant,
  type Rule,
  SHARED,
  type Scope,
  type ServiceAccount,
  type Workspace,
  layersFor,
  sameScope,
  serviceAccountLabel,
  serviceAccountRef,
} from "./model.js";

type Projects = Record<string, Project>;

/** A person's name, or a service account's label, for whoever `by` names. */
export const personName = (s: { people: Person[]; serviceAccounts: ServiceAccount[] }, by: string): string => {
  const account = s.serviceAccounts.find((a) => serviceAccountRef(a.id) === by);
  return account ? serviceAccountLabel(account) : (s.people.find((p) => p.email === by)?.name ?? by);
};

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

const languageNames = new Intl.DisplayNames(["en"], { type: "language" });

export function languageName(tag: string): string {
  try {
    return languageNames.of(tag) ?? tag;
  } catch {
    return tag;
  }
}

export function readmeFile(s: Scope): string {
  const base = s.locale === ALL_LOCALES ? "README.md" : `README.${s.locale}.md`;
  if (s.project === SHARED) return base;
  return s.source === ALL_SOURCES ? `projects/${s.project}/${base}` : `projects/${s.project}/sources/${s.source}/${base}`;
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

/** For how many drafts one request can ask what `changeWords` says. */
export const HEADLINES_AT_ONCE = 100;

/** What a pending change does and to what, as lists name it. `ruleName` is the rule a marker links to by id, which reads better. */
export function changeWords(change: Pick<Change, "ref" | "before" | "after">, ruleName?: string): { kind: string; title: string } {
  const subject = change.after ?? change.before;
  if (!subject) return { kind: "Change", title: change.ref };
  if (subject.kind === "marker") {
    const { list, key, state } = subject.value;
    return { kind: change.after ? `Turned ${state}` : "Reset", title: `${LIST_NAME[list]}: ${ruleName ?? key}` };
  }
  if (subject.kind === "project" && change.before && change.after) return { kind: "Project setting", title: subject.value.name };
  const did = !change.before ? "New" : change.after ? "Edited" : "Removed";
  return { kind: `${did} ${NOUN[subject.kind]}`, title: titleOf(subject) };
}

/** The rule a marker turns on or off: the nearest version its layer sees. */
export const markedRule = (marker: Marker, rules: Rule[]): Rule | undefined =>
  layersFor(marker.scope)
    .map((layer) => rules.find((r) => r.ruleId === marker.key && sameScope(r.scope, layer)))
    .find((rule) => rule !== undefined);

/** The marker of a rule that a change is about, before or after it. */
export function ruleMarkerOf({ before, after }: Pick<Change, "before" | "after">): Marker | undefined {
  const subject = after ?? before;
  return subject?.kind === "marker" && subject.value.list === "rules" ? subject.value : undefined;
}

/** The nearest lower layer with the same rule or preferred translation, which `e` overrides; null without one. */
export function overriddenLayer(e: Entity, ws: Pick<Workspace, "rules" | "terms">): Scope | null {
  if (e.kind !== "rule" && e.kind !== "term") return null;
  const same =
    e.kind === "rule"
      ? ws.rules.filter((r) => r.ruleId === e.value.ruleId)
      : ws.terms.filter((t) => termsOverlap(t.source, ignoresCase(t), e.value.source, ignoresCase(e.value)));
  const lower = layersFor(entityScope(e)).slice(1);
  return lower.find((layer) => same.some((v) => sameScope(v.scope, layer))) ?? null;
}
