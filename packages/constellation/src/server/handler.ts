import {
  type ApprovalRequest,
  type Change,
  type Entity,
  applyChanges,
  entityRef,
  entityScope,
  findConflicts,
  recordChange,
  toEntities,
} from "../changes.js";
import { type GlossaryFormat, builtInFormats } from "../formats.js";
import {
  ALL_LOCALES,
  type ActivityEvent,
  type Person,
  type PublishGrant,
  SHARED,
  type ProjectDelivery,
  type Workspace,
  canPublish,
  scopeKey,
} from "../model.js";
import { type Release, buildBundle, nextReleases, planReleases } from "../releases.js";
import { json, newToken, readJson, sha256 } from "./http.js";
import { HttpError, id, locale, object, parseEntity, scope, string } from "./parse.js";
import { type PasskeySignIn, authRoute, sessionIdentity } from "./passkeys.js";
import type { Identity, SnapshotStore } from "./ports.js";
import { SETTLED, type SqlDatabase, type SqlStatement, migrate } from "./sql.js";
import {
  type StoredRelease,
  insertEvent,
  insertRelease,
  loadDelivery,
  loadDrafts,
  loadEvents,
  loadPeople,
  loadPerson,
  loadReleases,
  loadRequests,
  loadWorkspace,
  publishEntity,
  saveDraft,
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
  requests: ApprovalRequest[];
  events: ActivityEvent[];
  formats: { id: string; label: string; import: boolean; export: boolean }[];
}

export interface Constellation {
  /** Answers /api/* and /glossaries/*; everything else is the host's (usually the UI's static files). */
  fetch(request: Request): Promise<Response>;
}

const EVERYWHERE: PublishGrant = { project: "*", locale: "*" };

const now = (): string => new Date().toISOString();

const refsOf = (body: Record<string, unknown>): Set<string> =>
  new Set(Array.isArray(body.refs) ? body.refs.map((r, i) => string(r, `refs[${i}]`, 300)) : []);

const noteOf = (body: Record<string, unknown>, field = "note"): string =>
  body[field] === undefined ? "" : string(body[field], field, 2000);

const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? "" : "s"}`;

const BUNDLE_PATH = /^\/glossaries\/([A-Za-z0-9_-]+)(?:@(\d+))?\.json$/;
const PROJECT_PATH = /^\/api\/projects\/([A-Za-z0-9_-]+)\/(token|pin)$/;
const REQUEST_PATH = /^\/api\/requests\/([A-Za-z0-9-]+)\/(approve|return|withdraw)$/;

export function createConstellation(options: ConstellationOptions): Constellation {
  const { db, snapshots } = options;
  const passkeys = typeof options.identity === "function" ? null : options.identity;
  const identity = typeof options.identity === "function" ? options.identity : sessionIdentity(db, options.identity);
  const formats = options.formats ?? builtInFormats;
  const admins = new Set(options.admins.map((email) => email.toLowerCase()));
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
    const [workspace, drafts, releases, people, delivery, requests, events] = await Promise.all([
      loadWorkspace(db),
      loadDrafts(db),
      loadReleases(db),
      loadPeople(db),
      loadDelivery(db),
      loadRequests(db),
      loadEvents(db),
    ]);
    return {
      me: { ...me, admin: admins.has(me.email) },
      signIn: passkeys ? "passkeys" : "external",
      workspace,
      drafts,
      releases: releases.map(({ snapshot: _snapshot, ...release }) => release),
      people: people.map((p) => ({ ...p, admin: admins.has(p.email) })),
      delivery: delivery.map(({ tokenHash: _tokenHash, ...d }) => d),
      requests,
      events,
      formats: formats.map((f) => ({ id: f.id, label: f.label, import: f.import !== undefined, export: f.export !== undefined })),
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

  function assertCanPublish(me: Person, changes: Change[]): void {
    const denied = [...new Set(changes.filter((c) => !canPublish(me.grants, c.scope)).map((c) => scopeKey(c.scope)))];
    if (denied.length > 0) throw new HttpError(403, `You can't publish to ${denied.join(", ")}. Request approval instead.`);
  }

  /** Writes `changes`, cuts one release per affected project and stores their bundles, all or nothing. */
  async function publish(me: Person, changes: Change[], note: string, movePins: Set<string>, extra: (titles: string) => SqlStatement[]) {
    const [published, releases] = await Promise.all([loadWorkspace(db), loadReleases(db)]);
    if (findConflicts(published, changes).length > 0)
      throw new HttpError(409, "Someone published over some of these changes. Review them first.");
    const after = applyChanges(published, changes);
    const created = nextReleases(releases, planReleases(published, after, changes), { note, by: me.email, at: now() });
    const allReleases = [...releases, ...created];
    // A fresh key per publish: a publish that loses the race below can't overwrite the winner's snapshot.
    const publishId = crypto.randomUUID();
    const stored: StoredRelease[] = created.map((r) => ({ ...r, snapshot: `bundles/${r.project}/${r.number}-${publishId}.json` }));
    await Promise.all(stored.map((r) => snapshots.put(r.snapshot, JSON.stringify(buildBundle(after, allReleases, r.project, r.number)))));
    const names =
      stored.length > 0
        ? stored.map((r) => `${after.projects[r.project]?.name ?? r.project} ${r.number}`).join(", ")
        : plural(changes.length, "change");
    // A deleted project's token must stop working: the project can't be managed anymore.
    const deletedProjects = changes
      .filter((c) => c.after === null && c.before?.kind === "project")
      .map((c) => c.ref.slice("project:".length));
    await commit([
      ...changes.map(publishEntity),
      ...stored.map(insertRelease),
      ...stored
        .filter((r) => movePins.has(r.project))
        .map((r) => ({ sql: "UPDATE delivery SET pin = ? WHERE project = ? AND pin IS NOT NULL", params: [r.number, r.project] })),
      ...deletedProjects.map((project) => ({ sql: "DELETE FROM delivery WHERE project = ?", params: [project] })),
      ...extra(names),
    ]);
  }

  /** Adds edits to the shared draft. Each item is an entity to save, or a ref with `after: null` to delete. */
  async function draft(me: Person, items: { ref: string; after: Entity | null }[]): Promise<void> {
    const [published, drafts] = await Promise.all([loadWorkspace(db), loadDrafts(db)]);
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
    let entities: Entity[];
    try {
      entities = format.import?.({ content, target, workspace: applyChanges(published, drafts) }) ?? [];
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
    const denied = [...projects].filter((project) => !canPublish(me.grants, { project, locale: ALL_LOCALES }));
    if (denied.length > 0) throw new HttpError(403, `You can't move the pin of ${denied.join(", ")}`);
    return projects;
  }

  async function publishRoute(me: Person, body: Record<string, unknown>): Promise<Response> {
    const changes = await pickDrafts(body);
    assertCanPublish(me, changes);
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
    };
    // D1 rejects rows over 2 MB; non-ASCII text can take 3 bytes per character.
    if (new TextEncoder().encode(JSON.stringify(changes)).length > 1_900_000) {
      throw new HttpError(413, "These changes are too big for one request. Split them into smaller requests.");
    }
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
    assertCanPublish(me, request.changes);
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
    // Drafts made while the request waited were based on the old published entry; rebase them onto what this publishes.
    const drafts = await loadDrafts(db);
    const rebased = request.changes.flatMap((change) => {
      const newer = drafts.find((d) => d.ref === change.ref);
      if (!newer) return [];
      const [kept] = recordChange([], { ...newer, before: change.after });
      return [kept ? saveDraft(kept) : { sql: "DELETE FROM drafts WHERE ref = ?", params: [change.ref] }];
    });
    await publish(me, request.changes, note, movePinsOf(me, body), (names) => [
      settle("approved"),
      ...rebased,
      event(
        me,
        "publish",
        `${me.name} approved and published ${names}`,
        [`Requested by ${requester}`, note].filter(Boolean).join(" · "),
        request.id,
      ),
    ]);
    return json(await state(me));
  }

  async function projectRoute(me: Person, project: string, action: string, body: Record<string, unknown>): Promise<Response> {
    if (!canPublish(me.grants, { project, locale: ALL_LOCALES })) throw new HttpError(403, `You can't change how ${project} is delivered`);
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
      grants: grants.map((g, i) => {
        const grant = object(g, `grants[${i}]`);
        return {
          project: grant.project === "*" || grant.project === SHARED ? grant.project : id(grant.project, `grants[${i}].project`),
          locale: grant.locale === "*" || grant.locale === ALL_LOCALES ? grant.locale : locale(grant.locale, `grants[${i}].locale`),
        };
      }),
    };
    if (!person.email.includes("@")) throw new HttpError(400, "email must be an email address");
    await commit([savePerson(person), event(me, "people", `${me.name} updated ${person.name}'s publish rights`)]);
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
