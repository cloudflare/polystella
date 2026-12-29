import type { Change, Workspace } from "../src/index.js";
import { changeWords, markedRule, overriddenLayer, ruleMarkerOf } from "../src/labels.js";
import { type DiffLine, changeDiff } from "../ui/src/describe.js";

/** How a change reads, worked out from everything at hand: `ws` is the workspace with every draft. The server's words are compared with it. */
export function describeChange(change: Change, ws: Workspace): { kind: string; title: string; diff: DiffLine[] } {
  const subject = change.after ?? change.before;
  const marker = ruleMarkerOf(change);
  const { kind, title } = changeWords(change, marker && markedRule(marker, ws.rules)?.category);
  const overrides = subject && !change.before && overriddenLayer(subject, ws) !== null;
  return { kind: overrides ? "New override" : kind, title, diff: changeDiff(change) };
}
