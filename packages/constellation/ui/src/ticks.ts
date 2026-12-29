import { ALL_LOCALES, ALL_SOURCES, type Project, SHARED, type Scope, sameScope, scopeKey } from "../../src/index.js";
import type { DraftList, Headline } from "../../src/server/drafts.js";
import type { ConstellationOverview } from "../../src/server/index.js";

/** A pending change with the version the server last gave it. */
export type Draft = Omit<ConstellationOverview["drafts"][number], "stored">;

/** One glossary with changes: a line in the publish window. */
export type Line = DraftList["layers"][number];

/** A draft in the version someone saw. */
export interface Seen {
  ref: string;
  version: string;
  scope: Scope;
}

export type Ticks<D extends Seen = Seen> = ReadonlyMap<string, D>;

export const draftsOf = ({ scope, drafts }: Line): Seen[] => drafts.map(([ref, version]) => ({ ref, version, scope }));

/** The glossary named beside "Editing", or null on a screen that has none. */
export const openGlossary = (tab: string, view: Scope): Scope | null =>
  tab === "projects" || tab === "activity" || tab === "inflections" ? null : view;

/** Only the open glossary starts ticked, and a shared list never does, because it reaches every project. */
export function startTicks(lines: Line[], open: Scope | null): Ticks {
  const line = open && open.project !== SHARED ? lines.find((l) => sameScope(l.scope, open)) : undefined;
  return new Map((line ? draftsOf(line) : []).map((d) => [d.ref, d]));
}

/**
 * What became of the drafts there were when the publish dialog opened, and of those ticked since (`ticks`, by ref). A tick
 * is for the version it was given to, so a draft that changes loses it until someone ticks what it says now.
 */
export function followDrafts<D extends Seen>(drafts: D[], opened: Seen[], ticks: Ticks<D>) {
  const refs = new Set(drafts.map((d) => d.ref));
  const before = new Set(opened.map((d) => d.ref));
  const now = new Set(drafts.map((d) => `${d.ref}\n${d.version}`));
  const differs = [...opened, ...ticks.values()].filter((d) => refs.has(d.ref) && !now.has(`${d.ref}\n${d.version}`));
  const ticked = new Set(drafts.filter((d) => ticks.get(d.ref)?.version === d.version).map((d) => d.ref));
  return {
    ticked,
    /** Drafts that lost their tick because they changed. */
    lost: drafts.filter((d) => ticks.has(d.ref) && !ticked.has(d.ref)),
    changed: new Set(differs.map((d) => d.ref)),
    added: new Set(drafts.filter((d) => !before.has(d.ref)).map((d) => d.ref)),
    /** Ticked drafts someone else published, discarded or sent for approval. */
    gone: [...ticks.values()].filter((d) => !refs.has(d.ref)),
  };
}

export interface LineBox {
  ticked: number;
  /** Without the drafts a ticked removal discards, which nobody can publish. */
  total: number;
  /** "off": there is nothing left in it to tick. */
  state: "all" | "some" | "none" | "off";
}

export function lineBox(line: Line, ticked: ReadonlySet<string>, discarded: { has: (ref: string) => boolean }): LineBox {
  const refs = line.drafts.map(([ref]) => ref).filter((ref) => !discarded.has(ref));
  const count = refs.filter((ref) => ticked.has(ref)).length;
  const state = refs.length === 0 ? "off" : count === refs.length ? "all" : count > 0 ? "some" : "none";
  return { ticked: count, total: refs.length, state };
}

/** A click on a line's box: ticks everything in it as it is now, or unticks everything once that's all ticked. */
export function clickLine(ticks: Ticks, line: Line, { state }: LineBox): Ticks {
  if (state === "off") return ticks;
  return state === "all" ? without(ticks, new Set(line.drafts.map(([ref]) => ref))) : withTicks(ticks, draftsOf(line));
}

export const withTicks = (ticks: Ticks, drafts: Seen[]): Ticks => new Map([...ticks, ...drafts.map((d) => [d.ref, d] as const)]);

export const without = (ticks: Ticks, refs: ReadonlySet<string>): Ticks => new Map([...ticks].filter(([ref]) => !refs.has(ref)));

/**
 * What a tick on a row is for: the draft whose text is on screen. Null while the list knows a newer version than the
 * headline or the opened draft shows, because then nobody has read what would be published.
 */
export const tickFor = (now: Seen, headline: Pick<Headline, "version">, opened: { version: string } | null): Seen | null =>
  headline.version === now.version && (opened === null || opened.version === now.version) ? now : null;

/**
 * A line's drafts in the order to show them: those already `shown` keep their place, then those that need attention, then
 * the rest, oldest first. So nothing moves under someone's pointer.
 */
export function rowOrder(line: Line, shown: string[], attention: ReadonlySet<string>): string[] {
  const refs = new Set(line.drafts.map(([ref]) => ref));
  return [...new Set([...shown.filter((ref) => refs.has(ref)), ...[...refs].filter((ref) => attention.has(ref)), ...refs])];
}

/** The open glossary first, then the shared lists, then the projects in the app's order; "all" goes before one source or locale. */
export function lineOrder(lines: Line[], open: Scope | null, projects: Record<string, Project>): Line[] {
  const ids = Object.keys(projects);
  const last = (index: number) => (index < 0 ? Number.MAX_SAFE_INTEGER : index);
  const places = new Map(
    lines.map(({ scope }) => [
      scopeKey(scope),
      [
        open && sameScope(scope, open) ? 0 : 1,
        scope.project === SHARED ? -1 : last(ids.indexOf(scope.project)),
        scope.source === ALL_SOURCES ? -1 : last((projects[scope.project]?.sources ?? []).findIndex((s) => s.id === scope.source)),
        scope.locale === ALL_LOCALES ? 0 : 1,
      ],
    ]),
  );
  return lines.toSorted((a, b) => {
    const [x, y] = [scopeKey(a.scope), scopeKey(b.scope)];
    const [to, than] = [places.get(x) ?? [], places.get(y) ?? []];
    const differs = to.findIndex((place, i) => place !== than[i]);
    return differs < 0 ? (x < y ? -1 : 1) : (to[differs] ?? 0) - (than[differs] ?? 0);
  });
}

/** "Jonas, Mina and 4 more". */
export function namesText(names: string[]): string {
  const [first = "", ...rest] = names;
  if (rest.length === 0) return first;
  const named = names.length > 3 ? names.slice(0, 2) : names.slice(0, -1);
  return `${named.join(", ")} and ${names.length > 3 ? `${names.length - 2} more` : rest.at(-1)}`;
}

const GLOSSARIES_NAMED = 5;

/** "2 in Shop · ja-JP, 1 in Global": how many drafts of which glossaries, without their titles. */
export function countsText(scopes: Scope[], label: (scope: Scope) => string): string {
  const counts = new Map<string, number>();
  for (const scope of scopes) counts.set(label(scope), (counts.get(label(scope)) ?? 0) + 1);
  const all = [...counts].map(([name, n]) => `${n.toLocaleString("en")} in ${name}`);
  const more = all.length - GLOSSARIES_NAMED;
  return more > 0
    ? `${all.slice(0, GLOSSARIES_NAMED).join(", ")} and more in ${more} other ${more === 1 ? "glossary" : "glossaries"}`
    : all.join(", ");
}
