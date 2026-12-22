import {
  type ApprovalRequest,
  type Change,
  type Entity,
  applyChanges,
  changeScopes,
  entityRef,
  entityScope,
  findConflicts,
  recordChange,
  toEntities,
} from "../changes.js";
import { type ReviewFlag, raisedReviews } from "../reviews.js";
import { type GlossaryFormat, builtInFormats } from "../formats.js";
import {
  ALL_LOCALES,
  ALL_SOURCES,
  type ActivityEvent,
  type Person,
  type Project,
  type PublishGrant,
  type RetiredSource,
  SHARED,
  type Scope,
  type ProjectDelivery,
  type Workspace,
  canPublish,
  isDeletedProject,
  sameScope,
  scopeKey,
} from "../model.js";
import {
  type DeploymentModels,
  type LayerModelSettings,
  type ModelCatalog,
  checkModelSettingsEdit,
  describeBreak,
  layerName,
  liveLayer,
  modelCatalog,
  modelSettingsSummary,
} from "../models.js";
import { sameEntry } from "../merge.js";
import { previewDigest } from "../preview.js";
import { type Release, buildBundle, nextReleases, planReleases } from "../releases.js";
import { json, newToken, readJson, sha256 } from "./http.js";
import { HttpError, id, locale, modelSettings, object, parseEntity, publishGrant, scope, string } from "./parse.js";
import { type PasskeySignIn, authRoute, sessionIdentity } from "./passkeys.js";
import type { Identity, SnapshotStore } from "./ports.js";
import { SETTLED, type SqlDatabase, type SqlStatement, migrate } from "./sql.js";
import {
  type StoredRelease,
  clearReview,
  deleteModelSettings,
  deleteModelSettingsOf,
  insertEvent,
  insertModelSettingChange,
  insertPublish,
  insertRelease,
  lastModelSettingChange,
  lastPublish,
  loadDelivery,
  loadDrafts,
  loadEvents,
  loadModelSettings,
  loadPeople,
  loadPerson,
  loadReleases,
  loadRequests,
  loadRetiredSources,
  loadReviews,
  loadWorkspace,
  publishEntity,
  raiseReview,
  retireSource,
  saveDraft,
  saveModelSettings,
  savePerson,
  saveRequest,
} from "./store.js";

export interface ConstellationOptions {
  db: SqlDatabase;
  snapshots: SnapshotStore;
  /** Who sent a request: an external sign-in such as `access()`, or `passkeys()` for Constellation's own sign-in. */
  identity: Identity | PasskeySignIn;
  /** Emails that can publish everywhere and manage people. */
  admins: string[];
  /** Export and import formats. Defaults to the built-ins. */
  formats?: GlossaryFormat[] | undefined;
  /** The models people may choose for translation, and the limits no setting or request can pass. Unset turns model settings off. */
  models?: DeploymentModels | undefined;
}

/** What GET /api/state and every write route answer. `workspace` is the published state. */
export interface ConstellationState {
  me: Person & { admin: boolean };
  /** "passkeys" when Constellation signs people in itself, so the app shows invites and sign-out. */
  signIn: "passkeys" | "external";
  workspace: Workspace;
  drafts: Change[];
  releases: Release[];
  /** `admin` people publish everywhere; their stored grants are ignored. */
  people: (Person & { admin: boolean })[];
  delivery: ProjectDelivery[];
  /** Deleted source ids, which their projects can't use again. */
  retiredSources: RetiredSource[];
  /** Published entries whose parent changed since they were published. */
  reviews: ReviewFlag[];
  requests: ApprovalRequest[];
  events: ActivityEvent[];
  formats: { id: string; label: string; import: boolean; export: boolean }[];
  /** The deployment's models and limits; null when it configures none. */
  models: ModelCatalog | null;
  modelSettings: LayerModelSettings[];
}

export interface Constellation {
  /** Answers /api/* and /glossaries/*; everything else is the host's (usually the UI's static files). */
  fetch(request: Request): Promise<Response>;
}

const EVERYWHERE: PublishGrant = { project: "*", source: "*", locale: "*" };

// Delivery is project-wide, so deleted sources can't matter, and a deleted project has no delivery left to change.
const canManage = (me: Person, project: string): boolean =>
  canPublish(me.grants, { project, source: ALL_SOURCES, locale: ALL_LOCALES }, []);

const now = (): string => new Date().toISOString();

const refsOf = (body: Record<string, unknown>): Set<string> =>
  new Set(Array.isArray(body.refs) ? body.refs.map((r, i) => string(r, `refs[${i}]`, 300)) : []);

const noteOf = (body: Record<string, unknown>, field = "note"): string =>
  body[field] === undefined ? "" : string(body[field], field, 2000);

const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? "" : "s"}`;

/** Why an entry can't live in `scope`, or null when its project and source exist in `ws`. */
function missingScope(ws: Workspace, scope: Scope): string | null {
  if (scope.project === SHARED) return null;
  const project = ws.projects[scope.project];
  if (!project) return `There's no project ${scope.project}`;
  if (scope.source !== ALL_SOURCES && !project.sources.some((s) => s.id === scope.source)) {
    return `${project.name} has no source ${scope.source}`;
  }
  return null;
}

/** Why a saved project reuses a deleted id: the whole project's, or one of its sources'. */
const reusedId = (project: Project, retired: RetiredSource[]): string | null => {
  if (isDeletedProject(project.id, retired)) return `The project id ${project.id} was deleted and can't be used again`;
  const reused = project.sources.find((s) => retired.some((r) => r.project === project.id && r.source === s.id));
  return reused ? `The source id ${reused.id} was deleted from ${project.name} and can't be used again` : null;
};

/** Sources a publish deletes from projects that still exist. */
const removedSources = (before: Workspace, after: Workspace): RetiredSource[] =>
  Object.values(after.projects).flatMap((project) =>
    (before.projects[project.id]?.sources ?? [])
      .filter((old) => !project.sources.some((s) => s.id === old.id))
      .map((old) => ({ project: project.id, source: old.id })),
  );

const BUNDLE_PATH = /^\/glossaries\/([A-Za-z0-9_-]+)(?:@(\d+))?\.json$/;
const PROJECT_PATH = /^\/api\/projects\/([A-Za-z0-9_-]+)\/(token|pin)$/;
const REQUEST_PATH = /^\/api\/requests\/([A-Za-z0-9-]+)\/(approve|return|withdraw)$/;

export function createConstellation(options: ConstellationOptions): Constellation {
  const { db, snapshots } = options;
  const passkeys = typeof options.identity === "function" ? null : options.identity;
  const identity = typeof options.identity === "function" ? options.identity : sessionIdentity(db, options.identity);
  const formats = options.formats ?? builtInFormats;
  const admins = new Set(options.admins.map((email) => email.toLowerCase()));
  const catalog = options.models === undefined ? null : modelCatalog(options.models);
  let ready: Promise<void> | undefined;

  async function signedIn(request: Request): Promise<Person> {
    const user = await identity(request);
    if (!user) throw new HttpError(401, "Sign in to use Constellation");
    const email = user.email.toLowerCase();
    let person = await loadPerson(db, email);
    if (!person) {
      // Recorded on first visit, so admins can find people to grant and the feed can show their names.
      person = { email, name: user.name ?? email, grants: [] };
      // DO NOTHING: an admin may have saved this person's grants a moment ago.
      await db.batch([
        { sql: "INSERT INTO people (email, name, grants) VALUES (?, ?, '[]') ON CONFLICT(email) DO NOTHING", params: [email, person.name] },
      ]);
    }
    return admins.has(email) ? { ...person, grants: [EVERYWHERE] } : person;
  }

  const nameOf = async (email: string): Promise<string> => (await loadPerson(db, email))?.name ?? email;

  const event = (me: Person, type: ActivityEvent["type"], title: string, detail = "", requestId: string | null = null): SqlStatement =>
    insertEvent({ id: crypto.randomUUID(), at: now(), by: me.email, type, title, detail, requestId });

  async function state(me: Person): Promise<ConstellationState> {
    const [workspace, drafts, releases, people, delivery, retiredSources, reviews, requests, events, modelSettingRows] = await Promise.all([
      loadWorkspace(db),
      loadDrafts(db),
      loadReleases(db),
      loadPeople(db),
      loadDelivery(db),
      loadRetiredSources(db),
      loadReviews(db),
      loadRequests(db),
      loadEvents(db),
      loadModelSettings(db),
    ]);
    return {
      me: { ...me, admin: admins.has(me.email) },
      signIn: passkeys ? "passkeys" : "external",
      workspace,
      drafts,
      releases: releases.map(({ snapshot: _snapshot, ...release }) => release),
      people: people.map((p) => ({ ...p, admin: admins.has(p.email) })),
      delivery: delivery.map(({ tokenHash: _tokenHash, ...d }) => d),
      retiredSources,
      reviews,
      requests,
      events,
      formats: formats.map((f) => ({ id: f.id, label: f.label, import: f.import !== undefined, export: f.export !== undefined })),
      models: catalog,
      modelSettings: modelSettingRows,
    };
  }

  /** Runs a write batch, turning the database's race guards into 409s. */
  async function commit(statements: SqlStatement[]): Promise<void> {
    try {
      await db.batch(statements);
    } catch (error) {
      const message = String(error);
      if (message.includes(SETTLED)) throw new HttpError(409, "This request is already closed");
      if (message.includes("UNIQUE")) throw new HttpError(409, "Someone else published at the same time. Reload and try again.");
      throw error;
    }
  }

  function assertCanPublish(me: Person, changes: Change[], retired: RetiredSource[]): void {
    const uncovered = changes.flatMap(changeScopes).filter((s) => !canPublish(me.grants, s, retired));
    const denied = [...new Set(uncovered.map(scopeKey))];
    if (denied.length > 0) throw new HttpError(403, `You can't publish to ${denied.join(", ")}. Request approval instead.`);
  }

  /**
   * Writes `changes`, cuts one release per affected project and stores their bundles, all or nothing.
   * Deleting a source deletes its published entries in the same write and retires its id.
   * `approval` holds a request's preview digest and the one its approver confirmed, if any; the confirmed one wins.
   */
  async function publish(
    me: Person,
    changes: Change[],
    note: string,
    movePins: Set<string>,
    extra: (titles: string) => SqlStatement[],
    approval?: { requested: string; confirmed: string | undefined },
  ) {
    // Read before the state, so any publish that lands in between takes this number first and this one fails.
    const sequence = await lastPublish(db);
    const [published, releases, retired] = await Promise.all([loadWorkspace(db), loadReleases(db), loadRetiredSources(db)]);
    assertCanPublish(me, changes, retired);
    const edited = applyChanges(published, changes);
    const publishedRefs = new Set(toEntities(published).map(entityRef));
    const problemWith = ({ ref, before, after }: Change): string | null => {
      if (after) return after.kind === "project" ? reusedId(after.value, retired) : missingScope(edited, after.value.scope);
      // Deleting a published entry is always fine, even one a deleted project left behind.
      // One already deleted with its source gets this clearer message rather than a conflict.
      if (before && before.kind !== "project" && !publishedRefs.has(ref)) return missingScope(published, before.value.scope);
      return null;
    };
    for (const change of changes) {
      const problem = problemWith(change);
      if (problem)
        throw new HttpError(409, `${problem}, so these changes can't be published. Discard them, or include the change that adds it.`);
    }
    if (findConflicts(published, changes).length > 0)
      throw new HttpError(409, "Someone published over some of these changes. Review them first.");
    if (approval) {
      // Checked against the state this publish writes over; a publish landing after this read fails on `sequence`.
      const current = await previewDigest(published, changes);
      if (current !== (approval.confirmed ?? approval.requested))
        throw new HttpError(
          409,
          "Inherited entries changed since this request was made, so it now publishes something else. Review the new preview and approve again.",
        );
    }
    const removed = removedSources(published, edited);
    const inRemoved = (scope: Scope) => removed.some((r) => r.project === scope.project && r.source === scope.source);
    const cleanup = toEntities(edited)
      .filter((e) => e.kind !== "project" && inRemoved(entityScope(e)))
      .map((e): Change => ({
        id: crypto.randomUUID(),
        ref: entityRef(e),
        scope: entityScope(e),
        before: e,
        after: null,
        by: me.email,
        at: now(),
      }));
    // Deleting a source deletes its locale entries too, so the publisher needs those layers as well.
    assertCanPublish(me, cleanup, retired);
    const written = [...changes, ...cleanup];
    const after = applyChanges(edited, cleanup);
    const created = nextReleases(releases, planReleases(published, after, written), { note, by: me.email, at: now() });
    const allReleases = [...releases, ...created];
    // A fresh key per publish: a publish that loses the race below can't overwrite the winner's snapshot.
    const publishId = crypto.randomUUID();
    const stored: StoredRelease[] = created.map((r) => ({ ...r, snapshot: `bundles/${r.project}/${r.number}-${publishId}.json` }));
    await Promise.all(stored.map((r) => snapshots.put(r.snapshot, JSON.stringify(buildBundle(after, allReleases, r.project, r.number)))));
    const names =
      stored.length > 0
        ? stored.map((r) => `${after.projects[r.project]?.name ?? r.project} ${r.number}`).join(", ")
        : plural(changes.length, "change");
    // A deleted project's token must stop working, and its id is retired with all its sources so grants for it cover nothing.
    const deletedProjects = changes
      .filter((c) => c.after === null && c.before?.kind === "project")
      .map((c) => c.ref.slice("project:".length));
    const at = now();
    await commit([
      insertPublish(sequence + 1),
      ...written.map(publishEntity),
      // Publishing an edit or reset of a flagged entry settles its review; entries whose parent changed get one.
      ...written.map((c) => clearReview(c.ref)),
      ...raisedReviews(published, after).map((r) => raiseReview({ ...r, at })),
      ...removed.map(retireSource),
      ...deletedProjects.flatMap((project) =>
        (published.projects[project]?.sources ?? []).map((s) => retireSource({ project, source: s.id })),
      ),
      ...stored.map(insertRelease),
      ...stored
        .filter((r) => movePins.has(r.project))
        .map((r) => ({ sql: "UPDATE delivery SET pin = ? WHERE project = ? AND pin IS NOT NULL", params: [r.number, r.project] })),
      ...deletedProjects.map((project) => ({ sql: "DELETE FROM delivery WHERE project = ?", params: [project] })),
      ...deletedProjects.map((project) => deleteModelSettingsOf(project)),
      ...removed.map((r) => deleteModelSettingsOf(r.project, r.source)),
      ...extra(names),
    ]);
  }

  /** Adds edits to the shared draft. Each item is an entity to save, or a ref with `after: null` to delete. */
  async function draft(me: Person, items: { ref: string; after: Entity | null }[]): Promise<void> {
    const [published, drafts, retired] = await Promise.all([loadWorkspace(db), loadDrafts(db), loadRetiredSources(db)]);
    const publishedByRef = new Map(toEntities(published).map((e) => [entityRef(e), e]));
    let pending = drafts;
    const at = now();
    for (const { ref, after } of items) {
      const before = publishedByRef.get(ref) ?? null;
      const subject = after ?? before ?? pending.find((d) => d.ref === ref)?.after;
      if (!subject) throw new HttpError(404, `Nothing to delete at ${ref}`);
      if (before && after && scopeKey(entityScope(before)) !== scopeKey(entityScope(after))) {
        throw new HttpError(400, "An entry can't move to another layer; delete it and add it there");
      }
      pending = recordChange(pending, { id: crypto.randomUUID(), ref, scope: entityScope(subject), before, after, by: me.email, at });
    }
    const view = applyChanges(published, pending);
    for (const { after } of items) {
      const problem = !after ? null : after.kind === "project" ? reusedId(after.value, retired) : missingScope(view, after.value.scope);
      if (problem) throw new HttpError(400, problem);
      // Two markers for one entry in one layer would leave its state up to list order.
      const marker = after?.kind === "marker" ? after.value : null;
      if (
        marker &&
        view.markers.some((m) => m.id !== marker.id && m.list === marker.list && sameScope(m.scope, marker.scope) && sameEntry(m, marker))
      )
        throw new HttpError(400, "This layer already turns that entry on or off. Reset it there first.");
    }
    const refs = new Set(items.map((i) => i.ref));
    await commit(
      [...refs].map((ref) => {
        const change = pending.find((d) => d.ref === ref);
        return change ? saveDraft(change) : { sql: "DELETE FROM drafts WHERE ref = ?", params: [ref] };
      }),
    );
  }

  async function saveDraftRoute(me: Person, body: Record<string, unknown>): Promise<Response> {
    const items = Array.isArray(body.items) ? body.items : [];
    if (items.length === 0 || items.length > 5000) throw new HttpError(400, "Send between 1 and 5000 items");
    await draft(
      me,
      items.map((value, i) => {
        const item = object(value, `items[${i}]`);
        const after = item.after === null ? null : parseEntity(item.after);
        return { ref: after ? entityRef(after) : string(item.ref, `items[${i}].ref`, 300), after };
      }),
    );
    return json(await state(me));
  }

  const formatOf = (value: unknown, capability: "import" | "export"): GlossaryFormat => {
    const format = formats.find((f) => f.id === value && f[capability]);
    if (!format) throw new HttpError(400, `No format ${String(value)} that can ${capability}`);
    return format;
  };

  async function importRoute(me: Person, body: Record<string, unknown>): Promise<Response> {
    const format = formatOf(body.format, "import");
    const target = scope(body.scope, "scope");
    const content = string(body.content, "content", 5_000_000);
    const [published, drafts] = await Promise.all([loadWorkspace(db), loadDrafts(db)]);
    const workspace = applyChanges(published, drafts);
    const missing = missingScope(workspace, target);
    if (missing) throw new HttpError(400, missing);
    let entities: Entity[];
    try {
      entities = format.import?.({ content, target, workspace }) ?? [];
    } catch (error) {
      throw new HttpError(400, `Couldn't import this file: ${error instanceof Error ? error.message : String(error)}`);
    }
    // Plugins are trusted code, but their output goes through the same checks as the UI's.
    if (!Array.isArray(entities)) throw new HttpError(400, `The ${format.label} format returned no entries`);
    if (entities.length > 5000) throw new HttpError(413, "Import at most 5000 entries at a time");
    const parsed = entities.map(parseEntity);
    if (parsed.length > 0)
      await draft(
        me,
        parsed.map((after) => ({ ref: entityRef(after), after })),
      );
    return json({ ...(await state(me)), imported: parsed.length });
  }

  async function exportRoute(url: URL): Promise<Response> {
    const format = formatOf(url.searchParams.get("format"), "export");
    const project = url.searchParams.get("project") === SHARED ? SHARED : id(url.searchParams.get("project"), "project");
    const loc = locale(url.searchParams.get("locale"), "locale");
    const [workspace, releases] = await Promise.all([loadWorkspace(db), loadReleases(db)]);
    let file;
    try {
      file = format.export?.({ workspace, releases, project, locale: loc });
    } catch (error) {
      throw new HttpError(400, error instanceof Error ? error.message : String(error));
    }
    if (!file) throw new HttpError(400, "Nothing to export");
    return new Response(file.content, {
      headers: {
        "content-type": `${file.contentType}; charset=utf-8`,
        "content-disposition": `attachment; filename="${file.name.replace(/[^\w.-]/g, "_")}"`,
        "x-content-type-options": "nosniff",
        "cache-control": "no-store",
      },
    });
  }

  async function pickDrafts(body: Record<string, unknown>): Promise<Change[]> {
    const refs = refsOf(body);
    const picked = (await loadDrafts(db)).filter((d) => refs.has(d.ref));
    if (picked.length === 0) throw new HttpError(400, "Pick at least one pending change");
    return picked;
  }

  // Deleting by ref and time leaves a draft alone if someone edited it after it was picked.
  const removeDrafts = (changes: Change[]): SqlStatement[] =>
    changes.map((c) => ({ sql: "DELETE FROM drafts WHERE ref = ? AND at = ?", params: [c.ref, c.at] }));

  function movePinsOf(me: Person, body: Record<string, unknown>): Set<string> {
    const projects = new Set(Array.isArray(body.movePins) ? body.movePins.map((s, i) => id(s, `movePins[${i}]`)) : []);
    const denied = [...projects].filter((project) => !canManage(me, project));
    if (denied.length > 0) throw new HttpError(403, `You can't move the pin of ${denied.join(", ")}`);
    return projects;
  }

  async function publishRoute(me: Person, body: Record<string, unknown>): Promise<Response> {
    const changes = await pickDrafts(body);
    const note = noteOf(body);
    await publish(me, changes, note, movePinsOf(me, body), (names) => [
      ...removeDrafts(changes),
      event(me, "publish", `${me.name} published ${names}`, note),
    ]);
    return json(await state(me));
  }

  async function requestRoute(me: Person, body: Record<string, unknown>): Promise<Response> {
    const changes = await pickDrafts(body);
    const note = noteOf(body);
    // D1 rejects rows over 2 MB; non-ASCII text can take 3 bytes per character.
    if (new TextEncoder().encode(JSON.stringify(changes)).length > 1_900_000) {
      throw new HttpError(413, "These changes are too big for one request. Split them into smaller requests.");
    }
    const request: ApprovalRequest = {
      id: crypto.randomUUID(),
      by: me.email,
      at: now(),
      note,
      changes,
      status: "pending",
      settledBy: null,
      settledAt: null,
      comment: "",
      preview: await previewDigest(await loadWorkspace(db), changes),
    };
    await commit([
      saveRequest(request),
      ...removeDrafts(changes),
      event(me, "request", `${me.name} asked to publish ${plural(changes.length, "change")}`, note, request.id),
    ]);
    return json(await state(me));
  }

  /** Sends a request's changes back to the draft, keeping any newer edit to the same entry on top. */
  async function returnToDraft(request: ApprovalRequest): Promise<SqlStatement[]> {
    const drafts = await loadDrafts(db);
    return request.changes.map((returned) => {
      const newer = drafts.find((d) => d.ref === returned.ref);
      const [merged] = newer ? recordChange([returned], newer) : [returned];
      return merged ? saveDraft(merged) : { sql: "DELETE FROM drafts WHERE ref = ?", params: [returned.ref] };
    });
  }

  async function settleRoute(me: Person, requestId: string, action: string, body: Record<string, unknown>): Promise<Response> {
    const [request] = await loadRequests(db, requestId);
    if (!request) throw new HttpError(404, "No such request");
    if (request.status !== "pending") throw new HttpError(409, "This request is already closed");
    const requester = await nameOf(request.by);
    const settle = (status: ApprovalRequest["status"], comment = ""): SqlStatement =>
      saveRequest({ ...request, status, settledBy: me.email, settledAt: now(), comment });

    if (action === "withdraw") {
      if (request.by !== me.email) throw new HttpError(403, "Only the person who asked can withdraw a request");
      await commit([
        settle("withdrawn"),
        ...(await returnToDraft(request)),
        event(me, "request", `${me.name} withdrew a request`, "", request.id),
      ]);
      return json(await state(me));
    }
    assertCanPublish(me, request.changes, await loadRetiredSources(db));
    if (action === "return") {
      const comment = noteOf(body, "comment");
      await commit([
        settle("changes", comment),
        ...(await returnToDraft(request)),
        event(me, "request", `${me.name} asked ${requester} for changes`, comment, request.id),
      ]);
      return json(await state(me));
    }
    const note = noteOf(body) || request.note;
    const confirmed = body.confirm === undefined ? undefined : string(body.confirm, "confirm", 100);
    // Drafts made while the request waited were based on the old published entry; rebase them onto what this publishes.
    const drafts = await loadDrafts(db);
    const rebased = request.changes.flatMap((change) => {
      const newer = drafts.find((d) => d.ref === change.ref);
      // A draft of the same id in another layer stays unrebased, so publishing it conflicts instead of moving the entry.
      if (!newer || scopeKey(newer.scope) !== scopeKey(change.scope)) return [];
      const [kept] = recordChange([], { ...newer, before: change.after });
      return [kept ? saveDraft(kept) : { sql: "DELETE FROM drafts WHERE ref = ?", params: [change.ref] }];
    });
    await publish(
      me,
      request.changes,
      note,
      movePinsOf(me, body),
      (names) => [
        settle("approved"),
        ...rebased,
        event(
          me,
          "publish",
          `${me.name} approved and published ${names}`,
          [`Requested by ${requester}`, note].filter(Boolean).join(" · "),
          request.id,
        ),
      ],
      { requested: request.preview, confirmed },
    );
    return json(await state(me));
  }

  /** Keeps flagged entries as they are. Changes no bundle, so it applies at once for people who can publish the entry's layer. */
  async function keepRoute(me: Person, body: Record<string, unknown>): Promise<Response> {
    const items: unknown[] = Array.isArray(body.flags) ? body.flags : [];
    if (items.length === 0 || items.length > 5000) throw new HttpError(400, "Send between 1 and 5000 flags");
    const [flags, published, retired] = await Promise.all([loadReviews(db), loadWorkspace(db), loadRetiredSources(db)]);
    const entities = new Map(toEntities(published).map((e) => [entityRef(e), e]));
    const byRef = new Map(
      items.map((item, i) => {
        const f = object(item, `flags[${i}]`);
        return [string(f.ref, `flags[${i}].ref`, 300), string(f.at, `flags[${i}].at`, 100)] as const;
      }),
    );
    const kept = [...byRef].map(([ref, at]) => {
      const entity = entities.get(ref);
      // A flag raised again after it was shown needs a fresh look.
      if (!entity || !flags.some((flag) => flag.ref === ref && flag.at === at)) {
        throw new HttpError(409, "This review changed since you looked. Reload and check it again.");
      }
      return { ref, at, scope: entityScope(entity) };
    });
    const denied = [...new Set(kept.filter((k) => !canPublish(me.grants, k.scope, retired)).map((k) => scopeKey(k.scope)))];
    if (denied.length > 0) throw new HttpError(403, `You can't publish to ${denied.join(", ")}, so you can't keep these entries.`);
    await commit([
      ...kept.map((k) => ({ sql: "DELETE FROM reviews WHERE ref = ? AND at = ?", params: [k.ref, k.at] })),
      event(me, "publish", `${me.name} kept ${kept.length === 1 ? "1 entry" : `${kept.length} entries`} after a parent change`),
    ]);
    return json(await state(me));
  }

  async function projectRoute(me: Person, project: string, action: string, body: Record<string, unknown>): Promise<Response> {
    if (!canManage(me, project)) throw new HttpError(403, `You can't change how ${project} is delivered`);
    const config = (await loadWorkspace(db)).projects[project];
    if (!config) throw new HttpError(404, `No project called ${project}`);
    if (action === "token") {
      const token = newToken();
      await commit([
        {
          sql: "INSERT INTO delivery (project, token_hash) VALUES (?, ?) ON CONFLICT(project) DO UPDATE SET token_hash = excluded.token_hash",
          params: [project, await sha256(token)],
        },
        event(me, "delivery", `${me.name} rotated the ${config.name} access token`, "Builds need the new token from now on."),
      ]);
      return json({ token });
    }
    const pin = body.release === null ? null : body.release;
    if (pin !== null && (typeof pin !== "number" || !(await loadReleases(db, project)).some((r) => r.number === pin))) {
      throw new HttpError(400, `${project} has no release ${String(pin)}`);
    }
    await commit([
      {
        sql: "INSERT INTO delivery (project, pin) VALUES (?, ?) ON CONFLICT(project) DO UPDATE SET pin = excluded.pin",
        params: [project, pin],
      },
      event(
        me,
        "delivery",
        pin === null ? `${me.name} moved ${config.name} to the latest release` : `${me.name} pinned ${config.name} to release ${pin}`,
      ),
    ]);
    return json(await state(me));
  }

  async function peopleRoute(me: Person, body: Record<string, unknown>): Promise<Response> {
    if (!admins.has(me.email)) throw new HttpError(403, "Only admins can manage people");
    if (!Array.isArray(body.grants)) throw new HttpError(400, "grants must be a list");
    const grants: unknown[] = body.grants;
    const person: Person = {
      email: string(body.email, "email", 320).trim().toLowerCase(),
      name: string(body.name, "name", 200),
      grants: grants.map((g, i) => publishGrant(g, `grants[${i}]`)),
    };
    if (!person.email.includes("@")) throw new HttpError(400, "email must be an email address");
    await commit([savePerson(person), event(me, "people", `${me.name} updated ${person.name}'s publish rights`)]);
    return json(await state(me));
  }

  /** Sets or resets one layer's model settings. They apply at once: no draft, no approval and no release. */
  async function modelSettingsRoute(me: Person, body: Record<string, unknown>): Promise<Response> {
    if (!catalog) throw new HttpError(400, "This installation has no models configured");
    const target = scope(body.scope, "scope");
    const settings = body.settings === null ? null : modelSettings(body.settings, catalog);
    const revision = body.revision ?? 0;
    if (typeof revision !== "number" || !Number.isInteger(revision) || revision < 0)
      throw new HttpError(400, "revision must be a whole number");
    // Read before the state, so a publish or settings change landing after these reads makes this write fail.
    const [publishNumber, changeNumber] = await Promise.all([lastPublish(db), lastModelSettingChange(db)]);
    const [published, rows, retired] = await Promise.all([loadWorkspace(db), loadModelSettings(db), loadRetiredSources(db)]);
    const name = layerName(published, target);
    if (!canPublish(me.grants, target, retired))
      throw new HttpError(403, `You can't change model settings for ${name}: that needs publish rights on it`);
    const current = rows.find((r) => scopeKey(r.scope) === scopeKey(target));
    // A stored row for a locale the publish removed stays resettable.
    const missing =
      missingScope(published, target) ??
      (liveLayer(published, target) || (!settings && current)
        ? null
        : `${layerName(published, { ...target, locale: ALL_LOCALES })} doesn't use ${target.locale}`);
    if (missing) throw new HttpError(400, missing);
    if ((current?.revision ?? 0) !== revision)
      throw new HttpError(409, `Someone changed the model settings for ${name} since you loaded them. Reload and try again.`);
    if (!settings && !current) return json(await state(me));
    const edit = checkModelSettingsEdit(catalog, published, rows, target, settings);
    if (edit.problems.length > 0) throw new HttpError(400, edit.problems.join(" "));
    if (edit.breaks.length > 0) {
      const messages = edit.breaks.map((b) => describeBreak(catalog, published, b, target));
      return json({ error: `This change would break model settings elsewhere. ${messages.join(" ")}`, breaks: edit.breaks }, 409);
    }
    const before = current ? modelSettingsSummary(catalog, current.settings) : "";
    const after = settings ? modelSettingsSummary(catalog, settings) : "";
    const number = changeNumber + 1;
    try {
      await db.batch([
        insertModelSettingChange(number, publishNumber),
        settings ? saveModelSettings({ scope: target, settings, revision: number }) : deleteModelSettings(target),
        event(
          me,
          "models",
          `${me.name} ${settings ? "changed" : "reset"} the model settings for ${name}`,
          [after || "Inherits everything", before && `was: ${before}`].filter(Boolean).join(" · "),
        ),
      ]);
    } catch (error) {
      const message = String(error);
      // Only the change counter's guards: a duplicate number, or a NULL publish when another publish landed.
      if (message.includes("model_setting_changes.number") || message.includes("model_setting_changes.publish"))
        throw new HttpError(409, "Someone changed model settings or published at the same time. Reload and try again.");
      throw error;
    }
    return json(await state(me));
  }

  async function bundleRoute(request: Request, project: string, pinned: string | undefined): Promise<Response> {
    const [delivery] = await loadDelivery(db, project);
    const token = /^Bearer (.+)$/i.exec(request.headers.get("authorization") ?? "")?.[1];
    if (!delivery?.tokenHash || !token || (await sha256(token)) !== delivery.tokenHash) {
      return json({ error: `Send the ${project} access token as a Bearer token` }, 401);
    }
    const number = pinned === undefined ? delivery.pin : Number(pinned);
    const releases = await loadReleases(db, project);
    const release = number === null ? releases.at(-1) : releases.find((r) => r.number === number);
    const body = release && (await snapshots.get(release.snapshot));
    if (!release || !body) return json({ error: `${project} has no release ${number ?? "yet"}` }, 404);
    const build: Person = { email: `${project} build`, name: `${project} build`, grants: [] };
    await commit([
      { sql: "UPDATE delivery SET fetched_at = ?, fetched_release = ? WHERE project = ?", params: [now(), release.number, project] },
      ...(delivery.fetchedRelease === release.number
        ? []
        : [event(build, "delivery", `${project} build fetched release ${release.number}`)]),
    ]);
    return new Response(body, { headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
  }

  async function route(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const { pathname } = url;
    const bundle = BUNDLE_PATH.exec(pathname);
    if (bundle?.[1] && request.method === "GET") return bundleRoute(request, bundle[1], bundle[2]);
    if (!pathname.startsWith("/api/")) return json({ error: "Not found" }, 404);
    if (passkeys && pathname.startsWith("/api/auth/")) {
      return authRoute(request, pathname, {
        db,
        config: passkeys,
        admins,
        signedIn,
        event,
        answer: async (me, statements) => {
          await commit(statements);
          return json(await state(me));
        },
      });
    }

    const me = await signedIn(request);
    if (request.method === "GET" && pathname === "/api/state") return json(await state(me));
    if (request.method === "GET" && pathname === "/api/export") return exportRoute(url);
    if (request.method !== "POST") return json({ error: "Not found" }, 404);
    const body = await readJson(request);
    if (pathname === "/api/drafts") return saveDraftRoute(me, body);
    if (pathname === "/api/drafts/discard") {
      await commit([...refsOf(body)].map((ref) => ({ sql: "DELETE FROM drafts WHERE ref = ?", params: [ref] })));
      return json(await state(me));
    }
    if (pathname === "/api/import") return importRoute(me, body);
    if (pathname === "/api/publish") return publishRoute(me, body);
    if (pathname === "/api/requests") return requestRoute(me, body);
    if (pathname === "/api/people") return peopleRoute(me, body);
    if (pathname === "/api/reviews/keep") return keepRoute(me, body);
    if (pathname === "/api/model-settings") return modelSettingsRoute(me, body);
    const settle = REQUEST_PATH.exec(pathname);
    if (settle?.[1] && settle[2]) return settleRoute(me, settle[1], settle[2], body);
    const project = PROJECT_PATH.exec(pathname);
    if (project?.[1] && project[2]) return projectRoute(me, project[1], project[2], body);
    return json({ error: "Not found" }, 404);
  }

  return {
    async fetch(request) {
      try {
        ready ??= migrate(db).catch((error: unknown) => {
          ready = undefined;
          throw error;
        });
        await ready;
        return await route(request);
      } catch (error) {
        if (error instanceof HttpError) return json({ error: error.message }, error.status);
        throw error;
      }
    },
  };
}
