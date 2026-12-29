import {
  ALL_LOCALES,
  ALL_SOURCES,
  type DntEntry,
  type InflectionRules,
  type Marker,
  type PublishGrant,
  type Readme,
  type RetiredSource,
  type Rule,
  type Scope,
  type Project,
  type Term,
  type Workspace,
  canPublish,
  scopeKey,
} from "./model.js";

export type Entity =
  | { kind: "rule"; value: Rule }
  | { kind: "dnt"; value: DntEntry }
  | { kind: "term"; value: Term }
  | { kind: "readme"; value: Readme }
  | { kind: "marker"; value: Marker }
  | { kind: "project"; value: Project }
  | { kind: "inflection"; value: InflectionRules };

export type EntityKind = Entity["kind"];

/** A pending edit. `before` null creates the entity, `after` null deletes it. */
export interface Change {
  id: string;
  /** One pending change per entity, see entityRef. */
  ref: string;
  /** The layer the entity lives in: decides who can publish it and which projects it reaches. */
  scope: Scope;
  before: Entity | null;
  after: Entity | null;
  by: string;
  /** ISO 8601. */
  at: string;
}

const entityId = (e: Entity): string =>
  e.kind === "readme" ? scopeKey(e.value.scope) : e.kind === "inflection" ? e.value.language : e.value.id;

export const entityRef = (e: Entity): string => `${e.kind}:${entityId(e)}`;

export const entityScope = (e: Entity): Scope =>
  e.kind === "project" ? { project: e.value.id, source: ALL_SOURCES, locale: ALL_LOCALES } : e.value.scope;

/**
 * Every layer a change writes: its own scope and those of its before and after. They differ only for a draft
 * rebased after an approval moved its entry, and publishing it would delete the entry from the other layer.
 */
export const changeScopes = (c: Change): Scope[] => [c.scope, ...[c.before, c.after].flatMap((e) => (e ? [entityScope(e)] : []))];

export const canPublishChange = (grants: PublishGrant[], c: Change, retired: RetiredSource[]): boolean =>
  changeScopes(c).every((s) => canPublish(grants, s, retired));

// Key order is stable for values built the same way, which is all drafts need to spot an undo.
const sameEntity = (a: Entity | null, b: Entity | null): boolean => JSON.stringify(a) === JSON.stringify(b);

/**
 * Adds an edit to the pending list. A second edit to the same entity keeps the first `before`,
 * and an edit that ends where it started (including create-then-delete) leaves nothing pending.
 */
export function recordChange<C extends Change>(pending: C[], change: C): C[] {
  const existing = pending.find((c) => c.ref === change.ref);
  const merged: C = existing ? { ...change, id: existing.id, before: existing.before } : change;
  const rest = pending.filter((c) => c.ref !== change.ref);
  return sameEntity(merged.before, merged.after) ? rest : [...rest, merged];
}

/** Every entity in `ws`, projects first, then rules, DNT, terms, READMEs, markers and inflection rules, each in list order. */
export const toEntities = (ws: Workspace): Entity[] => [
  ...Object.values(ws.projects).map((value): Entity => ({ kind: "project", value })),
  ...ws.rules.map((value): Entity => ({ kind: "rule", value })),
  ...ws.dnt.map((value): Entity => ({ kind: "dnt", value })),
  ...ws.terms.map((value): Entity => ({ kind: "term", value })),
  ...ws.readmes.map((value): Entity => ({ kind: "readme", value })),
  ...ws.markers.map((value): Entity => ({ kind: "marker", value })),
  ...ws.inflections.map((value): Entity => ({ kind: "inflection", value })),
];

export function toWorkspace(entities: Entity[]): Workspace {
  // No prototype, so `constructor` is no project and a project named `__proto__` is kept like any other.
  const projects = Object.create(null) as Record<string, Project>;
  const ws: Workspace = { projects, rules: [], dnt: [], terms: [], readmes: [], markers: [], inflections: [] };
  for (const e of entities) {
    if (e.kind === "project") ws.projects[e.value.id] = e.value;
    else if (e.kind === "rule") ws.rules.push(e.value);
    else if (e.kind === "dnt") ws.dnt.push(e.value);
    else if (e.kind === "term") ws.terms.push(e.value);
    else if (e.kind === "marker") ws.markers.push(e.value);
    else if (e.kind === "inflection") ws.inflections.push(e.value);
    else ws.readmes.push(e.value);
  }
  return ws;
}

/** The entity a change would overwrite, as it is in `ws` now. */
export const currentEntity = (ws: Workspace, ref: string): Entity | null => toEntities(ws).find((e) => entityRef(e) === ref) ?? null;

const byRef = (ws: Workspace): Map<string, Entity> => new Map(toEntities(ws).map((e) => [entityRef(e), e]));

/** Applies changes in order. Edits keep the entity's position, so rule order survives. */
export function applyChanges(ws: Workspace, changes: Pick<Change, "ref" | "after">[]): Workspace {
  // A Map keeps insertion order: replacing a value keeps its place, new refs go last.
  const entities = byRef(ws);
  for (const change of changes) {
    if (change.after === null) entities.delete(change.ref);
    else entities.set(change.ref, change.after);
  }
  return toWorkspace([...entities.values()]);
}

/** Changes whose `before` no longer matches the published state: someone published over them. */
export function findConflicts(published: Workspace, changes: Change[]): Change[] {
  const entities = byRef(published);
  return changes.filter((c) => !sameEntity(entities.get(c.ref) ?? null, c.before));
}

/** "closed": a publish removed everything the request changed; `comment` says why. */
export type RequestStatus = "pending" | "approved" | "changes" | "withdrawn" | "closed";

/** Changes someone without publish rights asked a publisher to publish. They leave the draft while pending. */
export interface ApprovalRequest {
  id: string;
  /** A person's email, or a service account's ref; a service account's changes never pass through the shared draft. */
  by: string;
  at: string;
  note: string;
  changes: Change[];
  status: RequestStatus;
  settledBy: string | null;
  settledAt: string | null;
  /** The publisher's reply when asking for changes, or why a publish closed the request. */
  comment: string;
  /** `previewDigest` when the request was made. Approving needs a fresh confirmation once it no longer matches. */
  preview: string;
}
