import { type ApprovalRequest, type Change, changeScopes } from "./changes.js";
import { type Scope, scopeKey } from "./model.js";

/** The error for a request someone already settled. The web app compares it to tell this apart from other refusals. */
export const REQUEST_CLOSED = "This request is already closed";

/** A request without its changes, which can take 2 MB: enough for lists, for who may approve it and for what a removal does to it. */
export interface RequestSummary extends Omit<ApprovalRequest, "changes"> {
  /** 0, with no `scopes`, for a settled request that was stored before summaries were. */
  changeCount: number;
  /** Every layer its changes write, each once. */
  scopes: Scope[];
}

export const summarizeChanges = (changes: Change[]): Pick<RequestSummary, "changeCount" | "scopes"> => ({
  changeCount: changes.length,
  scopes: [...new Map(changes.flatMap(changeScopes).map((s) => [scopeKey(s), s])).values()],
});
