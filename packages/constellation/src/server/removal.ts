import type { ApprovalRequest } from "../changes.js";
import type { RemovedScope } from "../deletions.js";
import type { ActivityEvent } from "../model.js";
import type { SqlStatement } from "./sql.js";
import { insertEvent } from "./store.js";

/**
 * SQL that's true when the layer named by three SQL expressions lies in a removed scope, matching `inRemoved`. The
 * scopes go in as one JSON parameter, so a statement stays far below D1's 100 parameters however much it removes.
 */
export const withinRemoved = (project: string, source: string, locale: string): string =>
  `EXISTS (SELECT 1 FROM json_each(?) AS r WHERE json_extract(r.value, '$.project') = ${project}
    AND json_extract(r.value, '$.source') IN ('*', ${source}) AND json_extract(r.value, '$.locale') IN ('*', ${locale}))`;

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

export interface Removal {
  removed: RemovedScope[];
  /** The publishes number this write inserts. */
  sequence: number;
  /** `draftKey` of every draft touching the removed scope when the publish read them. */
  readDrafts: string[];
  /** Ids of the pending requests touching it when the publish read them. The request being approved is settled first. */
  readRequests: string[];
  closes: { request: ApprovalRequest; event: ActivityEvent }[];
  by: string;
  at: string;
}

/** Runs last in a publish's write, after the approval rebased its drafts. */
export function removalStatements(r: Removal): SqlStatement[] {
  const scopes = JSON.stringify(r.removed);
  return [
    {
      // Inserting this publish's number again fails the whole write: a draft or request saved inside the removed
      // scope after the publish read them wasn't in the confirmed impact, so nothing is deleted.
      sql: `INSERT INTO publishes (number) SELECT ? WHERE
              EXISTS (SELECT 1 FROM drafts WHERE ${draftTouches} AND drafts.ref || char(10) || drafts.id || char(10) || drafts.at NOT IN (SELECT value FROM json_each(?)))
              OR EXISTS (SELECT 1 FROM requests WHERE status = 'pending' AND id NOT IN (SELECT value FROM json_each(?)) AND ${requestTouches})`,
      params: [r.sequence, scopes, scopes, scopes, JSON.stringify(r.readDrafts), JSON.stringify(r.readRequests), scopes, scopes, scopes],
    },
    {
      sql: `DELETE FROM reviews WHERE ref IN (SELECT ref FROM entities WHERE ${scopeWithin("entities.entity", "$.value.scope")})`,
      params: [scopes],
    },
    { sql: `DELETE FROM entities WHERE ${scopeWithin("entity", "$.value.scope")}`, params: [scopes] },
    { sql: `DELETE FROM drafts WHERE ${draftTouches}`, params: [scopes, scopes, scopes] },
    ...r.closes.flatMap(({ request, event }) => [
      insertEvent(event, { sql: "EXISTS (SELECT 1 FROM requests WHERE id = ? AND status = 'pending')", params: [request.id] }),
      {
        sql: "UPDATE requests SET status = 'closed', settled_by = ?, settled_at = ?, comment = ? WHERE id = ? AND status = 'pending'",
        params: [r.by, r.at, event.detail, request.id],
      },
    ]),
  ];
}
