import { type Change, applyChanges } from "../changes.js";
import { type DeletionImpact, type DeletionState, type RemovedScope, deletionImpact, inRemoved, removedScopes } from "../deletions.js";
import type { ActivityEvent, Workspace } from "../model.js";
import type { RequestSummary } from "../requests.js";
import type { SqlDatabase, SqlStatement } from "./sql.js";
import {
  type Draft,
  deleteModelSettingsOf,
  insertEvent,
  loadDrafts,
  loadModelSettings,
  loadPeople,
  loadRemoved,
  loadRequests,
  loadReviews,
  loadServiceAccounts,
  loadSourceDelivery,
  withinRemoved,
} from "./store.js";

const scopeWithin = (json: string, path: string): string =>
  withinRemoved(
    `json_extract(${json}, '${path}.project')`,
    `json_extract(${json}, '${path}.source')`,
    `json_extract(${json}, '${path}.locale')`,
  );

// Every layer a change writes (`changeScopes`): its own and its before's and after's, which project entities lack.
const draftTouches = `(${scopeWithin("drafts.scope", "$")} OR ${scopeWithin("drafts.before", "$.value.scope")} OR ${scopeWithin("drafts.after", "$.value.scope")})`;
const requestTouches = `EXISTS (SELECT 1 FROM json_each(requests.changes) AS c WHERE ${scopeWithin("c.value", "$.scope")}
  OR ${scopeWithin("c.value", "$.before.value.scope")} OR ${scopeWithin("c.value", "$.after.value.scope")})`;

/** The drafts that touch `removed`. */
export const loadDraftsIn = (db: SqlDatabase, removed: RemovedScope[]): Promise<Draft[]> => {
  const scopes = JSON.stringify(removed);
  return loadDrafts(db, `WHERE ${draftTouches}`, [scopes, scopes, scopes]);
};

export type RemovalImpact = DeletionImpact<Pick<Change, "ref" | "scope">, Draft>;

/** What the parts in `removed` hold and who works on them: enough for what removing any of them does. */
export interface RemovalState extends Omit<DeletionState<Draft>, "workspace"> {
  entries: Pick<Change, "ref" | "scope">[];
}

export async function loadRemovalState(
  db: SqlDatabase,
  removed: RemovedScope[],
  isAdmin: (email: string) => boolean,
): Promise<RemovalState> {
  const [entries, drafts, requests, reviews, sourceDelivery, people, serviceAccounts, modelSettings] = await Promise.all([
    loadRemoved(db, removed),
    loadDraftsIn(db, removed),
    loadRequests(db),
    loadReviews(db),
    loadSourceDelivery(db),
    loadPeople(db),
    loadServiceAccounts(db),
    loadModelSettings(db),
  ]);
  const everyone = people.map((p) => ({ ...p, admin: isAdmin(p.email) }));
  return { entries, drafts, requests, reviews, sourceDelivery, people: everyone, serviceAccounts, modelSettings };
}

/** What publishing `changes` removes, or null. `state` may hold more than that. `published` needs only the changed entries and their projects. */
export function impactIn(
  published: Workspace,
  { entries, ...state }: RemovalState,
  changes: Change[],
  approving?: string | undefined,
): RemovalImpact | null {
  const removed = removedScopes(published, applyChanges(published, changes));
  return deletionImpact(
    { ...state, workspace: published },
    changes,
    approving,
    entries.filter((e) => inRemoved(removed, e.scope)),
  );
}

export interface Removal {
  removed: RemovedScope[];
  /** The publishes number this write inserts. */
  sequence: number;
  /** `draftKey` of every draft touching the removed scope when the publish read them. */
  readDrafts: string[];
  /** Ids of the pending requests touching it when the publish read them. The request being approved is settled first. */
  readRequests: string[];
  /** `modelSettingsKey` of every model settings row in it when the publish read them. */
  readModelSettings: string[];
  closes: { request: RequestSummary; event: ActivityEvent }[];
  by: string;
  at: string;
}

/** Runs last in a publish's write, after the approval rebased its drafts. */
export function removalStatements(r: Removal): SqlStatement[] {
  const scopes = JSON.stringify(r.removed);
  return [
    {
      // Inserting this publish's number again fails the whole write: a draft, request or model setting saved inside
      // the removed scope after the publish read them wasn't in the confirmed impact, so nothing is deleted.
      sql: `INSERT INTO publishes (number) SELECT ? WHERE
              EXISTS (SELECT 1 FROM drafts WHERE ${draftTouches} AND drafts.ref || char(10) || drafts.id || char(10) || drafts.at NOT IN (SELECT value FROM json_each(?)))
              OR EXISTS (SELECT 1 FROM requests WHERE status = 'pending' AND id NOT IN (SELECT value FROM json_each(?)) AND ${requestTouches})
              OR EXISTS (SELECT 1 FROM model_settings AS m WHERE ${withinRemoved("m.project", "m.source", "m.locale")}
                AND m.project || char(10) || m.source || char(10) || m.locale || char(10) || m.revision NOT IN (SELECT value FROM json_each(?)))`,
      params: [
        r.sequence,
        scopes,
        scopes,
        scopes,
        JSON.stringify(r.readDrafts),
        JSON.stringify(r.readRequests),
        scopes,
        scopes,
        scopes,
        scopes,
        JSON.stringify(r.readModelSettings),
      ],
    },
    // shortcut: these two look at every entry of every project, 11,012 rows each to delete 1,100 where finding them by `layer`
    // took 3,305. Removing things is rare; use the index once it isn't.
    {
      sql: `DELETE FROM reviews WHERE ref IN (SELECT ref FROM entities WHERE ${scopeWithin("entities.entity", "$.value.scope")})`,
      params: [scopes],
    },
    { sql: `DELETE FROM entities WHERE ${scopeWithin("entity", "$.value.scope")}`, params: [scopes] },
    { sql: `DELETE FROM drafts WHERE ${draftTouches}`, params: [scopes, scopes, scopes] },
    deleteModelSettingsOf(r.removed),
    ...r.closes.flatMap(({ request, event }) => [
      insertEvent(event, { sql: "EXISTS (SELECT 1 FROM requests WHERE id = ? AND status = 'pending')", params: [request.id] }),
      {
        sql: "UPDATE requests SET status = 'closed', settled_by = ?, settled_at = ?, comment = ? WHERE id = ? AND status = 'pending'",
        params: [r.by, r.at, event.detail, request.id],
      },
    ]),
  ];
}
