import type { ApprovalRequest } from "../changes.js";
import type { RemovedScope } from "../deletions.js";
import type { ActivityEvent } from "../model.js";
import type { SqlStatement } from "./sql.js";
import { deleteModelSettingsOf, insertEvent, withinRemoved } from "./store.js";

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
  /** `modelSettingsKey` of every model settings row in it when the publish read them. */
  readModelSettings: string[];
  closes: { request: ApprovalRequest; event: ActivityEvent }[];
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
